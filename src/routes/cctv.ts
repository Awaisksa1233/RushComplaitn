import { Router, Request, Response, NextFunction, RequestHandler } from "express";
import crypto from "crypto";
import { Readable } from "stream";
import busboy from "busboy";
import { z } from "zod";
import { PrismaClient, StaffRole, MessageChannel } from "@prisma/client";
import {
  uploadStream,
  readObject,
  deleteObjectKey,
  isR2Configured,
  localStorageAllowed,
  StorageUnavailableError,
} from "../services/storage";
import { FILE_URL_SECRET } from "../config/env";
import { uploadLimiter } from "../middleware/security";
import { asyncHandler } from "../utils/asyncHandler";
import { safeEqual } from "../utils/crypto";
import { enqueueCctvTranscode, transcodeEnabled, getTranscodeProgress } from "../services/cctvTranscode";
import type { StaffPayload, StaffRequest } from "./admin";

/** Footage size cap per file (default 500 MB, hard ceiling 2 GB). */
export function cctvMaxBytes(): number {
  const mb = Number(process.env.CCTV_MAX_UPLOAD_MB || 500);
  const clamped = Number.isFinite(mb) && mb > 0 ? Math.min(mb, 2048) : 500;
  return Math.floor(clamped * 1024 * 1024);
}

export const CCTV_UPLOAD_ROLES: StaffRole[] = [StaffRole.OPS_MANAGER, StaffRole.CSM, StaffRole.ADMIN, StaffRole.BUSINESS_OWNER];
export const CCTV_DELETE_ROLES: StaffRole[] = [StaffRole.ADMIN, StaffRole.BUSINESS_OWNER];

export const CCTV_KEY = /^cctv\/\d+-[0-9a-f]{32}\.(mp4|mov|avi|mkv)$/;
const STREAM_TTL_SEC = 30 * 60;

interface VideoKind {
  ext: "mp4" | "mov" | "avi" | "mkv";
  mime: string;
}

/** Identify the container from its magic bytes; the client-declared MIME type is never trusted. */
export function sniffVideo(head: Buffer): VideoKind | null {
  if (head.length < 12) return null;
  if (head.subarray(4, 8).toString("latin1") === "ftyp") {
    return head.subarray(8, 12).toString("latin1") === "qt  "
      ? { ext: "mov", mime: "video/quicktime" }
      : { ext: "mp4", mime: "video/mp4" };
  }
  if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "AVI ") {
    return { ext: "avi", mime: "video/x-msvideo" };
  }
  if (head.subarray(0, 4).toString("hex") === "1a45dfa3") return { ext: "mkv", mime: "video/x-matroska" };
  return null;
}

function newCctvKey(ext: string): string {
  return `cctv/${Date.now()}-${crypto.randomBytes(16).toString("hex")}.${ext}`;
}

function streamSig(id: string, exp: number): string {
  return crypto.createHmac("sha256", FILE_URL_SECRET).update(`cctv:${id}:${exp}`).digest("hex");
}

export function signCctvStreamUrl(id: string, ttlSec = STREAM_TTL_SEC): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  return `/api/cctv/${encodeURIComponent(id)}?exp=${exp}&sig=${streamSig(id, exp)}`;
}

function verifyStreamSig(id: string, exp: unknown, sig: unknown): boolean {
  if (typeof exp !== "string" || !/^\d+$/.test(exp) || typeof sig !== "string" || !/^[0-9a-f]{64}$/i.test(sig)) return false;
  if (Number(exp) < Math.floor(Date.now() / 1000)) return false;
  return safeEqual(sig.toLowerCase(), streamSig(id, Number(exp)));
}

const metaSchema = z.object({
  camera: z.string().trim().max(120).optional().transform((v) => v || null),
  recordedAt: z
    .string()
    .trim()
    .max(40)
    .optional()
    .transform((v, ctx) => {
      if (!v) return null;
      const d = new Date(v);
      if (Number.isNaN(d.getTime())) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "recordedAt must be a valid date/time" });
        return z.NEVER;
      }
      return d;
    }),
  note: z.string().trim().max(1000).optional().transform((v) => v || null),
});

function serialize(row: any) {
  return {
    id: row.id,
    complaintId: row.complaintId,
    mimeType: row.mimeType,
    sizeBytes: Number(row.sizeBytes),
    originalName: row.originalName,
    camera: row.camera,
    recordedAt: row.recordedAt,
    note: row.note,
    uploadedByName: row.uploadedByName,
    processingStatus: row.processingStatus,
    processing: getTranscodeProgress(row.id) || null,
    createdAt: row.createdAt,
    streamUrl: signCctvStreamUrl(row.id),
    downloadUrl: `${signCctvStreamUrl(row.id)}&download=1`,
  };
}

class HttpError extends Error {
  constructor(public status: number, msg: string) {
    super(msg);
  }
}

interface ParsedUpload {
  key: string;
  kind: VideoKind;
  bytes: number;
  originalName: string | null;
  fields: Record<string, string>;
}

/**
 * Stream a single multipart file straight to R2 while counting bytes and checking magic bytes.
 * Nothing is buffered beyond the first few bytes and the in-flight multipart part.
 */
function receiveFootage(req: Request, maxBytes: number): Promise<ParsedUpload> {
  return new Promise((resolve, reject) => {
    let bb: busboy.Busboy;
    try {
      bb = busboy({
        headers: req.headers,
        limits: { files: 1, fileSize: maxBytes, fields: 8, fieldSize: 2000, parts: 10 },
      });
    } catch {
      return reject(new HttpError(400, "Expected a multipart/form-data upload"));
    }

    const fields: Record<string, string> = {};
    const abort = new AbortController();
    let settled = false;
    let sawFile = false;
    let uploadPromise: Promise<ParsedUpload> | null = null;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      abort.abort();
      req.unpipe(bb);
      req.resume();
      reject(err);
    };

    req.on("aborted", () => fail(new HttpError(400, "Upload aborted by client")));

    bb.on("field", (name, val) => {
      fields[name] = val;
    });

    bb.on("file", (_name, file, info) => {
      if (sawFile) {
        file.resume();
        return;
      }
      sawFile = true;
      file.on("limit", () => fail(new HttpError(413, `Footage exceeds the ${Math.round(maxBytes / 1048576)} MB limit`)));

      uploadPromise = (async () => {
        const it = file[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
        const pre: Buffer[] = [];
        let head = Buffer.alloc(0);
        while (head.length < 16) {
          const r = await it.next();
          if (r.done) break;
          pre.push(r.value);
          head = Buffer.concat([head, r.value]);
        }
        const kind = sniffVideo(head);
        if (!kind) throw new HttpError(400, "Unsupported footage format. Allowed: MP4, MOV, AVI, MKV.");

        let bytes = 0;
        const body = Readable.from(
          (async function* () {
            for (const c of pre) {
              bytes += c.length;
              yield c;
            }
            for (;;) {
              const r = await it.next();
              if (r.done) break;
              bytes += r.value.length;
              yield r.value;
            }
          })()
        );

        const key = newCctvKey(kind.ext);
        try {
          await uploadStream(key, body, kind.mime, abort.signal);
        } catch (err) {
          await deleteObjectKey(key).catch(() => {});
          throw err;
        }
        if ((file as any).truncated || settled) {
          await deleteObjectKey(key).catch(() => {});
          throw new HttpError(413, `Footage exceeds the ${Math.round(maxBytes / 1048576)} MB limit`);
        }
        const originalName = (info.filename || "").replace(/[^\w.\- ()]/g, "_").slice(0, 200) || null;
        return { key, kind, bytes, originalName, fields };
      })();
      uploadPromise.catch((err) => fail(err));
    });

    bb.on("error", () => fail(new HttpError(400, "Malformed multipart upload")));
    bb.on("close", () => {
      if (settled) return;
      if (!uploadPromise) return fail(new HttpError(400, "No footage file provided"));
      uploadPromise.then(
        (r) => {
          if (settled) {
            deleteObjectKey(r.key).catch(() => {});
            return;
          }
          settled = true;
          resolve(r);
        },
        (err) => fail(err)
      );
    });

    req.pipe(bb);
  });
}

interface AdminHelpers {
  requireStaff: RequestHandler;
  requireRoles: (...roles: StaffRole[]) => RequestHandler;
  loadClaim: (req: StaffRequest, res: Response) => Promise<{ id: string; site: string } | null>;
  auditLog: (prisma: PrismaClient, staff: StaffPayload | undefined, action: string, detail: string, complaintId?: string) => void;
}

/** Staff-only CCTV endpoints mounted on the admin router (branch scope enforced through loadClaim). */
export function registerCctvAdminRoutes(router: Router, prisma: PrismaClient, h: AdminHelpers) {
  router.get(
    "/claims/:id/cctv",
    h.requireStaff,
    asyncHandler(async (req: StaffRequest, res) => {
      const claim = await h.loadClaim(req, res);
      if (!claim) return;
      const rows = await prisma.cctvEvidence.findMany({
        where: { complaintId: claim.id },
        orderBy: { createdAt: "desc" },
      });
      return res.json({ items: rows.map(serialize), maxBytes: cctvMaxBytes() });
    })
  );

  router.post(
    "/claims/:id/cctv",
    uploadLimiter,
    h.requireStaff,
    h.requireRoles(...CCTV_UPLOAD_ROLES),
    asyncHandler(async (req: StaffRequest, res) => {
      const claim = await h.loadClaim(req, res);
      if (!claim) return;
      if (!isR2Configured() && !localStorageAllowed()) {
        return res.status(503).json({ error: "Media storage (Cloudflare R2) is not configured" });
      }
      const maxBytes = cctvMaxBytes();
      const declared = Number(req.headers["content-length"] || 0);
      if (declared && declared > maxBytes + 64 * 1024) {
        res.setHeader("Connection", "close");
        return res.status(413).json({ error: `Footage exceeds the ${Math.round(maxBytes / 1048576)} MB limit` });
      }

      let up: ParsedUpload;
      try {
        up = await receiveFootage(req, maxBytes);
      } catch (err: any) {
        if (err instanceof HttpError) {
          if (err.status === 413) res.setHeader("Connection", "close");
          return res.status(err.status).json({ error: err.message });
        }
        if (err instanceof StorageUnavailableError) return res.status(503).json({ error: err.message });
        console.error("[CCTV] upload failed:", err?.message || err);
        return res.status(502).json({ error: "Failed to store footage in R2" });
      }

      const meta = metaSchema.safeParse(up.fields);
      if (!meta.success) {
        await deleteObjectKey(up.key);
        return res.status(400).json({ error: meta.error.issues[0]?.message || "Invalid footage details" });
      }

      const staff = req.staff!;
      const row = await prisma.cctvEvidence.create({
        data: {
          complaintId: claim.id,
          storageKey: up.key,
          mimeType: up.kind.mime,
          sizeBytes: BigInt(up.bytes),
          originalName: up.originalName,
          camera: meta.data.camera,
          recordedAt: meta.data.recordedAt,
          note: meta.data.note,
          uploadedById: staff.staffId,
          uploadedByName: staff.name,
          processingStatus: transcodeEnabled() ? "PENDING" : "READY",
        },
      });
      enqueueCctvTranscode(prisma, row.id);
      const mb = (up.bytes / 1048576).toFixed(1);
      h.auditLog(prisma, staff, "CCTV_UPLOAD", `evidence=${row.id} size=${mb}MB camera=${meta.data.camera || "-"}`, claim.id);
      await prisma.message
        .create({
          data: {
            complaintId: claim.id,
            sender: staff.name,
            channel: MessageChannel.INTERNAL,
            body: `CCTV footage attached (${meta.data.camera || "camera not specified"}, ${mb} MB).`,
          },
        })
        .catch(() => {});
      return res.status(201).json({ item: serialize(row) });
    })
  );

  router.delete(
    "/claims/:id/cctv/:evidenceId",
    h.requireStaff,
    h.requireRoles(...CCTV_DELETE_ROLES),
    asyncHandler(async (req: StaffRequest, res) => {
      const claim = await h.loadClaim(req, res);
      if (!claim) return;
      const row = await prisma.cctvEvidence.findFirst({ where: { id: req.params.evidenceId, complaintId: claim.id } });
      if (!row) return res.status(404).json({ error: "Footage not found" });
      await deleteObjectKey(row.storageKey);
      await prisma.cctvEvidence.delete({ where: { id: row.id } });
      h.auditLog(prisma, req.staff, "CCTV_DELETE", `evidence=${row.id} camera=${row.camera || "-"}`, claim.id);
      return res.json({ success: true });
    })
  );
}

/**
 * Same-origin playback route for <video> elements (which cannot send Authorization headers).
 * Access is by a short-lived HMAC-signed URL issued only to authorised staff; Range requests are
 * forwarded to R2 so footage can be scrubbed without downloading the whole file.
 */
export function createCctvStreamRouter(prisma: PrismaClient): Router {
  const router = Router();
  router.get("/:id", async (req: Request, res: Response, _next: NextFunction) => {
    const id = req.params.id;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || !verifyStreamSig(id, req.query.exp, req.query.sig)) {
      return res.status(401).json({ error: "Invalid or expired footage link" });
    }
    const row = await prisma.cctvEvidence.findUnique({ where: { id } }).catch(() => null);
    if (!row || !CCTV_KEY.test(row.storageKey)) return res.status(404).json({ error: "Footage not found" });

    const rangeHeader = typeof req.headers.range === "string" && /^bytes=\d*-\d*$/.test(req.headers.range) ? req.headers.range : undefined;
    let obj;
    try {
      obj = await readObject(row.storageKey, rangeHeader);
    } catch (err: any) {
      if (err?.$metadata?.httpStatusCode === 416 || err?.name === "InvalidRange") {
        res.setHeader("Content-Range", `bytes */${row.sizeBytes}`);
        return res.status(416).end();
      }
      console.error("[CCTV] stream failed:", err?.message || err);
      return res.status(502).json({ error: "Failed to read footage" });
    }
    if (!obj) {
      if (rangeHeader) {
        res.setHeader("Content-Range", `bytes */${row.sizeBytes}`);
        return res.status(416).end();
      }
      return res.status(404).json({ error: "Footage not found" });
    }

    res.setHeader("Content-Type", row.mimeType);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.setHeader("Cache-Control", "private, no-store");
    if (req.query.download === "1") {
      const ext = row.storageKey.split(".").pop();
      res.setHeader("Content-Disposition", `attachment; filename="cctv-${row.complaintId}-${row.id}.${ext}"`);
    }
    if (obj.contentLength != null) res.setHeader("Content-Length", String(obj.contentLength));
    if (obj.partial && obj.contentRange) {
      res.status(206);
      res.setHeader("Content-Range", obj.contentRange);
    }
    obj.body.on("error", () => res.destroy());
    res.on("close", () => obj!.body.destroy());
    obj.body.pipe(res);
  });
  return router;
}
