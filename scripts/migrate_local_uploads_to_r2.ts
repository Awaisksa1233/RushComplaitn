/**
 * One-off: copy any media still on local disk (uploads/) into Cloudflare R2, so that all media lives in R2.
 * Keys are kept identical, so stored /api/files/<key> references keep working unchanged.
 *
 *   npx tsx scripts/migrate_local_uploads_to_r2.ts            # dry run: lists what would be copied
 *   npx tsx scripts/migrate_local_uploads_to_r2.ts --apply    # copy to R2 (skips objects already there)
 *   npx tsx scripts/migrate_local_uploads_to_r2.ts --apply --delete-local   # also remove local copies after a verified upload
 */
import dotenv from "dotenv";
dotenv.config();
import fs from "fs";
import path from "path";
import { HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getR2Client } from "../src/services/storage";
import { VALID_STORAGE_KEY } from "../src/utils/crypto";
import { CCTV_KEY } from "../src/routes/cctv";

const MIME: Record<string, string> = {
  jpg: "image/jpeg", png: "image/png", webp: "image/webp", pdf: "application/pdf",
  mp4: "video/mp4", mov: "video/quicktime", avi: "video/x-msvideo", mkv: "video/x-matroska",
};

function* walk(dir: string): Generator<string> {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

async function main() {
  const apply = process.argv.includes("--apply");
  const deleteLocal = process.argv.includes("--delete-local");
  const client = getR2Client();
  if (!client) throw new Error("R2 is not configured (R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY)");
  const Bucket = process.env.R2_BUCKET_NAME || "rushwash";
  const root = path.resolve(process.cwd(), "uploads");

  let copied = 0, skipped = 0, ignored = 0;
  for (const file of walk(root)) {
    const key = path.relative(root, file).split(path.sep).join("/");
    if (!VALID_STORAGE_KEY.test(key) && !CCTV_KEY.test(key)) {
      console.log(`ignore  ${key} (not a server-generated key)`);
      ignored++;
      continue;
    }
    const size = fs.statSync(file).size;
    const exists = await client
      .send(new HeadObjectCommand({ Bucket, Key: key }))
      .then((h) => h.ContentLength === size)
      .catch(() => false);
    if (exists) {
      skipped++;
      if (apply && deleteLocal) fs.unlinkSync(file);
      continue;
    }
    if (!apply) {
      console.log(`would copy ${key} (${size} bytes)`);
      copied++;
      continue;
    }
    await client.send(new PutObjectCommand({
      Bucket, Key: key, Body: fs.createReadStream(file), ContentLength: size,
      ContentType: MIME[key.split(".").pop() || ""] || "application/octet-stream",
    }));
    const head = await client.send(new HeadObjectCommand({ Bucket, Key: key }));
    if (head.ContentLength !== size) throw new Error(`Size mismatch after upload for ${key}`);
    console.log(`copied  ${key}`);
    copied++;
    if (deleteLocal) fs.unlinkSync(file);
  }
  console.log(`${apply ? "Copied" : "Would copy"}: ${copied} · already in R2: ${skipped} · ignored: ${ignored}`);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
