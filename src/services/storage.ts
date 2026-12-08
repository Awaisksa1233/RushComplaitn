import path from "path";
import fs from "fs";
import crypto from "crypto";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { VALID_STORAGE_KEY } from "../utils/crypto";
import { isProd } from "../config/env";

function getR2Config() {
  const accountId = process.env.R2_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  const bucketName = process.env.R2_BUCKET_NAME || "rushwash";
  const publicUrl = process.env.R2_PUBLIC_URL || "";
  const isR2Configured = Boolean(accountId && accessKeyId && secretAccessKey);
  return { accountId, accessKeyId, secretAccessKey, bucketName, publicUrl, isR2Configured };
}

let _r2Client: S3Client | null = null;
export function getR2Client(): S3Client | null {
  const { accountId, accessKeyId, secretAccessKey, isR2Configured } = getR2Config();
  if (!isR2Configured) return null;
  if (!_r2Client) {
    _r2Client = new S3Client({
      region: "auto",
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: accessKeyId!,
        secretAccessKey: secretAccessKey!,
      },
    });
  }
  return _r2Client;
}

// Legacy/test-only local directory (read for files written before R2-only storage; written only in tests).
const uploadsDir = path.resolve(process.cwd(), "uploads");

export const ALLOWED_UPLOAD_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
};

/** Magic-byte check so a renamed HTML/SVG/EXE cannot masquerade as an image or PDF. */
export function sniffMatches(buf: Buffer, mime: string): boolean {
  const h = buf.subarray(0, 12);
  switch (mime) {
    case "image/jpeg": return h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff;
    case "image/png": return h.subarray(0, 4).toString("hex") === "89504e47";
    case "image/webp": return h.subarray(0, 4).toString() === "RIFF" && h.subarray(8, 12).toString() === "WEBP";
    case "application/pdf": return h.subarray(0, 4).toString() === "%PDF";
    case "video/mp4":
    case "video/quicktime": return h.subarray(4, 8).toString() === "ftyp";
    default: return false;
  }
}

/** Keys are server-generated (random, extension derived from validated MIME); client filenames are never used. */
export function newObjectKey(prefix: string, mimeType: string): string {
  return `${prefix}/${Date.now()}-${crypto.randomBytes(16).toString("hex")}.${ALLOWED_UPLOAD_TYPES[mimeType]}`;
}

/**
 * All media is stored in Cloudflare R2. The local uploads/ directory is only ever written in the
 * automated test suite (NODE_ENV=test) or, for offline development, when explicitly opted in with
 * ALLOW_LOCAL_STORAGE_FALLBACK=true outside production. Production never writes media to local disk.
 */
export function localStorageAllowed(): boolean {
  if (process.env.NODE_ENV === "test") return true;
  return !isProd && process.env.ALLOW_LOCAL_STORAGE_FALLBACK === "true";
}

export class StorageUnavailableError extends Error {
  constructor(msg = "Media storage (Cloudflare R2) is not configured") {
    super(msg);
    this.name = "StorageUnavailableError";
  }
}

export function isR2Configured(): boolean {
  return getR2Config().isR2Configured;
}

export async function uploadFile(fileBuffer: Buffer, mimeType: string, prefix: string = "complaints"): Promise<string> {
  const { bucketName } = getR2Config();
  const client = getR2Client();
  const key = newObjectKey(prefix, mimeType);

  if (client) {
    // R2 errors propagate: media is never silently diverted to local disk.
    await client.send(
      new PutObjectCommand({ Bucket: bucketName, Key: key, Body: fileBuffer, ContentType: mimeType })
    );
    // Always go through the authenticated proxy route; objects are never public.
    return `/api/files/${key}`;
  }

  if (!localStorageAllowed()) throw new StorageUnavailableError();
  const localFilePath = resolveLocalPath(key)!;
  await fs.promises.mkdir(path.dirname(localFilePath), { recursive: true });
  await fs.promises.writeFile(localFilePath, fileBuffer, { mode: 0o640 });
  return `/api/files/${key}`;
}

/**
 * Stream an upload of unknown length to R2 (multipart under the hood) without buffering it in memory.
 * Used for large CCTV footage. Returns the number of bytes written.
 */
export async function uploadStream(key: string, body: Readable, mimeType: string, signal?: AbortSignal): Promise<void> {
  const { bucketName } = getR2Config();
  const client = getR2Client();
  if (client) {
    const up = new Upload({
      client,
      params: { Bucket: bucketName, Key: key, Body: body, ContentType: mimeType },
      queueSize: 4,
      partSize: 8 * 1024 * 1024,
      leavePartsOnError: false,
    });
    const onAbort = () => { up.abort().catch(() => {}); };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await up.done();
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    return;
  }

  if (!localStorageAllowed()) throw new StorageUnavailableError();
  const localFilePath = resolveLocalPath(key);
  if (!localFilePath) throw new Error("Invalid storage key");
  await fs.promises.mkdir(path.dirname(localFilePath), { recursive: true });
  try {
    await pipeline(body, fs.createWriteStream(localFilePath, { mode: 0o640 }), { signal });
  } catch (err) {
    await fs.promises.unlink(localFilePath).catch(() => {});
    throw err;
  }
}

export interface ObjectRead {
  body: Readable;
  contentType?: string;
  contentLength?: number;
  contentRange?: string;
  totalSize?: number;
  partial: boolean;
}

/** Read an object (optionally a byte range, e.g. "bytes=0-1023") for streaming playback. */
export async function readObject(key: string, range?: string): Promise<ObjectRead | null> {
  const client = getR2Client();
  const { bucketName } = getR2Config();
  if (client) {
    try {
      const r = await client.send(new GetObjectCommand({ Bucket: bucketName, Key: key, Range: range }));
      if (!r.Body) return null;
      const total = r.ContentRange ? Number(r.ContentRange.split("/")[1]) : r.ContentLength;
      return {
        body: r.Body as Readable,
        contentType: r.ContentType,
        contentLength: r.ContentLength,
        contentRange: r.ContentRange,
        totalSize: Number.isFinite(total) ? total : undefined,
        partial: Boolean(range && r.ContentRange),
      };
    } catch (err: any) {
      if (err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404) return null;
      throw err;
    }
  }

  const localPath = resolveLocalPath(key);
  if (!localPath || !fs.existsSync(localPath)) return null;
  const size = (await fs.promises.stat(localPath)).size;
  const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    let end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start >= size || start > end) return null;
    return {
      body: fs.createReadStream(localPath, { start, end }),
      contentLength: end - start + 1,
      contentRange: `bytes ${start}-${end}/${size}`,
      totalSize: size,
      partial: true,
    };
  }
  return { body: fs.createReadStream(localPath), contentLength: size, totalSize: size, partial: false };
}

/** Delete an object by raw storage key (no /api/files/ validation; caller must pass a server-generated key). */
export async function deleteObjectKey(key: string): Promise<void> {
  const client = getR2Client();
  const { bucketName } = getR2Config();
  if (client) {
    try {
      await client.send(new DeleteObjectCommand({ Bucket: bucketName, Key: key }));
    } catch (err: any) {
      console.warn("[Storage] R2 delete error:", err?.message || err);
    }
  }
  const localPath = resolveLocalPath(key);
  if (localPath && fs.existsSync(localPath)) {
    await fs.promises.unlink(localPath).catch(() => {});
  }
}

/** Resolve a key inside uploads/ — null if it would escape the directory. */
export function resolveLocalPath(key: string): string | null {
  const full = path.resolve(uploadsDir, key);
  return full.startsWith(uploadsDir + path.sep) ? full : null;
}

export async function getFileFromR2(key: string) {
  const client = getR2Client();
  const { bucketName } = getR2Config();
  if (!client) return null;
  try {
    return await client.send(
      new GetObjectCommand({
        Bucket: bucketName,
        Key: key,
      })
    );
  } catch (err) {
    return null;
  }
}

export function extractStorageKey(fileUrlOrKey: string | null | undefined): string | null {
  if (!fileUrlOrKey) return null;
  const trimmed = fileUrlOrKey.trim().split("?")[0];
  const key = trimmed.startsWith("/api/files/") ? trimmed.slice("/api/files/".length) : trimmed;
  return VALID_STORAGE_KEY.test(key) ? key : null;
}

export async function deleteFile(fileUrlOrKey: string | null | undefined): Promise<void> {
  const key = extractStorageKey(fileUrlOrKey);
  if (key) await deleteObjectKey(key);
}

export async function deleteFiles(urls: Array<string | null | undefined>): Promise<void> {
  await Promise.all(urls.filter(Boolean).map((u) => deleteFile(u)));
}

/** Remove all CCTV footage (R2 objects + rows) attached to the given tickets. */
export async function purgeCctvForComplaints(
  prisma: { cctvEvidence: { findMany: Function; deleteMany: Function } },
  complaintIds: string[]
): Promise<number> {
  if (!complaintIds.length) return 0;
  const rows: Array<{ storageKey: string }> = await prisma.cctvEvidence.findMany({
    where: { complaintId: { in: complaintIds } },
    select: { storageKey: true },
  });
  await Promise.all(rows.map((r) => deleteObjectKey(r.storageKey)));
  const r = await prisma.cctvEvidence.deleteMany({ where: { complaintId: { in: complaintIds } } });
  return r.count;
}
