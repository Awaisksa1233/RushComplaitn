import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { pipeline } from "stream/promises";
import { PrismaClient } from "@prisma/client";
import { readObject, uploadStream, deleteObjectKey } from "./storage";

/**
 * Background converter: makes every CCTV upload browser-playable (H.264 + AAC in a fast-start MP4,
 * max height CCTV_TRANSCODE_MAX_HEIGHT, default 720) and compresses it. Needs `ffmpeg`/`ffprobe` on PATH.
 * Files that are already H.264/AAC MP4 are left untouched. The original stays playable/downloadable
 * until the converted copy is stored, then it is swapped in and the original is deleted.
 */

const MAX_HEIGHT = Math.max(240, Number(process.env.CCTV_TRANSCODE_MAX_HEIGHT || 720));
const CRF = String(process.env.CCTV_TRANSCODE_CRF || 26);
const TIMEOUT_MS = Number(process.env.CCTV_TRANSCODE_TIMEOUT_MS || 60 * 60 * 1000);

export interface TranscodeProgress { stage: "queued" | "downloading" | "analyzing" | "converting" | "uploading"; pct: number }
const progress = new Map<string, TranscodeProgress>();
/** Live progress of a conversion (in-memory, single API process). Undefined when nothing is running for this id. */
export const getTranscodeProgress = (id: string) => progress.get(id);
const setProg = (id: string, stage: TranscodeProgress["stage"], pct = 0) => progress.set(id, { stage, pct: Math.max(0, Math.min(100, Math.round(pct))) });

export const transcodeEnabled = () => process.env.CCTV_TRANSCODE !== "off";

let ffmpegOk: boolean | null = null;
function run(cmd: string, args: string[], timeoutMs = TIMEOUT_MS, onLine?: (line: string) => void): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let buf = "";
    p.stdout.on("data", (d) => {
      if (onLine) {
        buf += d;
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        lines.forEach(onLine);
      } else out += d;
    });
    p.stderr.on("data", (d) => { err = (err + d).slice(-4000); });
    const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("error", (e) => { clearTimeout(t); reject(e); });
    p.on("close", (code) => { clearTimeout(t); resolve({ code: code ?? -1, out, err }); });
  });
}

async function hasFfmpeg(): Promise<boolean> {
  if (ffmpegOk !== null) return ffmpegOk;
  try {
    ffmpegOk = (await run("ffmpeg", ["-version"], 10_000)).code === 0 && (await run("ffprobe", ["-version"], 10_000)).code === 0;
  } catch {
    ffmpegOk = false;
  }
  if (!ffmpegOk) console.warn("[CCTV] ffmpeg/ffprobe not found on PATH — footage will not be converted.");
  return ffmpegOk;
}

/** True when the file is already an MP4 with H.264 (and AAC or no audio) — plays everywhere. */
async function alreadyPlayable(file: string): Promise<boolean> {
  const r = await run("ffprobe", ["-v", "error", "-show_entries", "format=format_name:stream=codec_type,codec_name", "-of", "json", file], 120_000);
  if (r.code !== 0) return false;
  try {
    const j = JSON.parse(r.out);
    const isMp4 = String(j.format?.format_name || "").includes("mp4");
    const streams: Array<{ codec_type: string; codec_name: string }> = j.streams || [];
    const v = streams.filter((s) => s.codec_type === "video");
    const a = streams.filter((s) => s.codec_type === "audio");
    return isMp4 && v.length === 1 && v[0].codec_name === "h264" && a.every((s) => s.codec_name === "aac");
  } catch {
    return false;
  }
}

async function durationSec(file: string): Promise<number> {
  const r = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], 120_000);
  const n = Number(r.out.trim());
  return Number.isFinite(n) && n > 0 ? n : 0;
}

async function processOne(prisma: PrismaClient, id: string): Promise<void> {
  const row = await prisma.cctvEvidence.findUnique({ where: { id } });
  if (!row || row.processingStatus === "READY") return;
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "cctv-"));
  const input = path.join(dir, "in");
  const output = path.join(dir, "out.mp4");
  let newKey: string | null = null;
  try {
    await prisma.cctvEvidence.update({ where: { id }, data: { processingStatus: "PROCESSING", processingError: null } });
    setProg(id, "downloading");
    const obj = await readObject(row.storageKey);
    if (!obj) throw new Error("source object missing");
    await pipeline(obj.body, fs.createWriteStream(input));

    setProg(id, "analyzing");
    const total = await durationSec(input);
    if (await alreadyPlayable(input)) {
      await prisma.cctvEvidence.update({ where: { id }, data: { processingStatus: "READY" } });
      return;
    }

    setProg(id, "converting");
    const r = await run("ffmpeg", [
      "-nostdin", "-nostats", "-progress", "pipe:1", "-y", "-i", input,
      "-map", "0:v:0", "-map", "0:a:0?",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", CRF, "-pix_fmt", "yuv420p",
      "-vf", `scale=-2:'min(${MAX_HEIGHT},ih)'`,
      "-c:a", "aac", "-b:a", "96k",
      "-movflags", "+faststart", output,
    ], TIMEOUT_MS, (line) => {
      const m = /^out_time_(?:us|ms)=(\d+)/.exec(line); // both are microseconds in ffmpeg's progress output
      if (m && total > 0) setProg(id, "converting", (Number(m[1]) / 1e6 / total) * 99);
    });
    if (r.code !== 0) throw new Error(`ffmpeg exit ${r.code}: ${r.err.split("\n").slice(-3).join(" ").slice(0, 300)}`);

    const size = (await fs.promises.stat(output)).size;
    setProg(id, "uploading", 99);
    newKey = `cctv/${Date.now()}-${crypto.randomBytes(16).toString("hex")}.mp4`;
    await uploadStream(newKey, fs.createReadStream(output), "video/mp4");

    const oldKey = row.storageKey;
    try {
      await prisma.cctvEvidence.update({
        where: { id },
        data: { storageKey: newKey, mimeType: "video/mp4", sizeBytes: BigInt(size), processingStatus: "READY", processingError: null },
      });
    } catch {
      // Row was deleted while converting: don't leave an orphan behind.
      await deleteObjectKey(newKey);
      return;
    }
    await deleteObjectKey(oldKey);
    console.log(`[CCTV] converted ${id}: ${(Number(row.sizeBytes) / 1048576).toFixed(1)} MB -> ${(size / 1048576).toFixed(1)} MB`);
  } catch (err: any) {
    if (newKey) await deleteObjectKey(newKey).catch(() => {});
    console.error(`[CCTV] conversion failed for ${id}:`, err?.message || err);
    await prisma.cctvEvidence
      .update({ where: { id }, data: { processingStatus: "FAILED", processingError: String(err?.message || err).slice(0, 300) } })
      .catch(() => {});
  } finally {
    progress.delete(id);
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// One conversion at a time: ffmpeg is CPU-heavy and must not starve the API.
const queue: string[] = [];
let busy = false;

async function drain(prisma: PrismaClient) {
  if (busy) return;
  busy = true;
  try {
    while (queue.length) {
      const id = queue.shift()!;
      if (!(await hasFfmpeg())) {
        await prisma.cctvEvidence
          .update({ where: { id }, data: { processingStatus: "FAILED", processingError: "ffmpeg not installed on server" } })
          .catch(() => {});
        continue;
      }
      await processOne(prisma, id);
    }
  } finally {
    busy = false;
  }
}

export function enqueueCctvTranscode(prisma: PrismaClient, id: string) {
  if (!transcodeEnabled()) {
    prisma.cctvEvidence.update({ where: { id }, data: { processingStatus: "READY" } }).catch(() => {});
    return;
  }
  if (!queue.includes(id)) { queue.push(id); setProg(id, "queued"); }
  void drain(prisma);
}

/** On boot: resume anything left PENDING/PROCESSING (new uploads, pre-existing footage, interrupted jobs). */
export async function resumeCctvTranscodes(prisma: PrismaClient) {
  if (!transcodeEnabled()) return;
  const rows = await prisma.cctvEvidence.findMany({
    where: { processingStatus: { in: ["PENDING", "PROCESSING"] } },
    select: { id: true },
    orderBy: { createdAt: "asc" },
  });
  rows.forEach((r) => enqueueCctvTranscode(prisma, r.id));
}
