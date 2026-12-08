import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import request from "supertest";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import jwt from "jsonwebtoken";
import { StaffRole, ComplaintType } from "@prisma/client";
import { InMemoryPrismaClient, createIsolatedApp } from "./helpers/inMemoryPrisma";
import { STAFF_JWT_SECRET } from "../src/config/env";
import { signCustomerToken } from "../src/middleware/auth";
import { sniffVideo } from "../src/routes/cctv";
import { localStorageAllowed, uploadFile, StorageUnavailableError } from "../src/services/storage";
import { runRetention } from "../src/services/retention";

const UPLOADS = path.resolve(process.cwd(), "uploads");

function staffToken(s: any) {
  const pwdFp = crypto.createHmac("sha256", STAFF_JWT_SECRET).update(s.passwordHash).digest("hex").slice(0, 16);
  return jwt.sign(
    { staffId: s.id, name: s.name, role: s.role, branch: s.branch, email: s.email, pwdFp },
    STAFF_JWT_SECRET,
    { expiresIn: "1h", audience: "rush-staff", issuer: "rush-care" }
  );
}

/** Minimal MP4-looking payload: "ftyp" box header + filler. */
function fakeMp4(size = 4096): Buffer {
  const b = Buffer.alloc(size, 7);
  b.writeUInt32BE(24, 0);
  b.write("ftypisom", 4, "latin1");
  for (let i = 12; i < size; i++) b[i] = i % 251;
  return b;
}

describe("Staff CCTV footage upload (R2-only media)", { timeout: 30000 }, () => {
  let mem: InMemoryPrismaClient;
  let app: any;
  const tok: Record<string, string> = {};
  let customerToken: string;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    mem = new InMemoryPrismaClient();
    app = createIsolatedApp(mem);
    const mk = async (name: string, role: StaffRole, branch = "All Branches") =>
      mem.staffUser.create({ data: { name, email: `${name.replace(/\s/g, ".").toLowerCase()}@test.local`, role, branch, active: true, passwordHash: "hash-" + name } });
    tok.ops = staffToken(await mk("Ops Kharj", StaffRole.OPS_MANAGER, "RUSH Al Kharj"));
    tok.opsOther = staffToken(await mk("Ops Other", StaffRole.OPS_MANAGER, "OTHER_BRANCH"));
    tok.csm = staffToken(await mk("Csm One", StaffRole.CSM));
    tok.finance = staffToken(await mk("Fin One", StaffRole.FINANCE));
    tok.admin = staffToken(await mk("Admin One", StaffRole.ADMIN));

    const cust = await mem.customer.upsert({
      where: { licensePlate_phone: { licensePlate: "9999ZZZ", phone: "500009999" } },
      update: {},
      create: { name: "Cctv Customer", phone: "500009999", licensePlate: "9999ZZZ", vehicleModel: "Test" },
    });
    customerToken = signCustomerToken({ customerId: cust.id, phone: cust.phone, licensePlate: cust.licensePlate, scope: "otp" }, "30m");
    await mem.complaint.create({
      data: {
        id: "C-CCTV-1",
        customerId: cust.id,
        type: ComplaintType.DAMAGE,
        assignedRole: StaffRole.OPS_MANAGER,
        site: "RUSH Al Kharj",
        posRecordId: "POS-CCTV-1",
        posRecordLabel: "Visit",
        summary: "Scratch on bumper",
      },
    });
  });

  afterEach(() => {
    for (const r of mem.cctvEvidences) if (!createdKeys.includes(r.storageKey)) createdKeys.push(r.storageKey);
  });

  afterAll(() => {
    for (const k of createdKeys) {
      const p = path.resolve(UPLOADS, k);
      if (p.startsWith(UPLOADS + path.sep) && fs.existsSync(p)) fs.unlinkSync(p);
    }
  });

  const upload = (token: string, file: Buffer, name = "clip.mp4") =>
    request(app)
      .post("/api/admin/claims/C-CCTV-1/cctv")
      .set("Authorization", `Bearer ${token}`)
      .field("camera", "Tunnel exit cam 2")
      .field("recordedAt", "2026-12-07T14:32:00+03:00")
      .field("note", "Shows vehicle leaving tunnel")
      .attach("file", file, name);

  it("sniffs supported containers by magic bytes, not by declared type", () => {
    expect(sniffVideo(fakeMp4())?.ext).toBe("mp4");
    const mov = fakeMp4();
    mov.write("qt  ", 8, "latin1");
    expect(sniffVideo(mov)?.ext).toBe("mov");
    const avi = Buffer.alloc(16);
    avi.write("RIFF", 0, "latin1");
    avi.write("AVI ", 8, "latin1");
    expect(sniffVideo(avi)?.ext).toBe("avi");
    expect(sniffVideo(Buffer.from("1a45dfa3000000000000000000000000", "hex"))?.ext).toBe("mkv");
    expect(sniffVideo(Buffer.from("<html><script>alert(1)</script>"))).toBeNull();
  });

  it("lets ops/CSM upload footage, streams it to storage, records metadata, audit + internal note", async () => {
    const file = fakeMp4(200_000);
    const res = await upload(tok.ops, file);
    expect(res.status).toBe(201);
    const item = res.body.item;
    expect(item.sizeBytes).toBe(file.length);
    expect(item.camera).toBe("Tunnel exit cam 2");
    expect(item.mimeType).toBe("video/mp4");
    expect(item.uploadedByName).toBe("Ops Kharj");
    expect(item.streamUrl).toMatch(/^\/api\/cctv\/[^?]+\?exp=\d+&sig=[0-9a-f]{64}$/);

    const row = mem.cctvEvidences.find((r) => r.id === item.id);
    expect(row.storageKey).toMatch(/^cctv\/\d+-[0-9a-f]{32}\.mp4$/);
    expect(fs.readFileSync(path.resolve(UPLOADS, row.storageKey)).equals(file)).toBe(true);
    expect(mem.auditLogs.some((a) => a.action === "CCTV_UPLOAD" && a.complaintId === "C-CCTV-1")).toBe(true);
    expect(mem.messages.some((m) => m.complaintId === "C-CCTV-1" && m.channel === "INTERNAL" && /CCTV footage attached/.test(m.body))).toBe(true);

    expect((await upload(tok.csm, fakeMp4(), "b.mp4")).status).toBe(201);
  });

  it("lists footage for in-scope staff (incl. finance, read-only) and hides it from other branches", async () => {
    const list = await request(app).get("/api/admin/claims/C-CCTV-1/cctv").set("Authorization", `Bearer ${tok.finance}`);
    expect(list.status).toBe(200);
    expect(list.body.items.length).toBeGreaterThanOrEqual(2);
    expect(list.body.maxBytes).toBe(500 * 1024 * 1024);

    const other = await request(app).get("/api/admin/claims/C-CCTV-1/cctv").set("Authorization", `Bearer ${tok.opsOther}`);
    expect(other.status).toBe(404);
    expect((await upload(tok.opsOther, fakeMp4())).status).toBe(404);

    const detail = await request(app).get("/api/admin/claims/C-CCTV-1").set("Authorization", `Bearer ${tok.admin}`);
    expect(detail.body.cctvCount).toBe(list.body.items.length);
  });

  it("rejects finance uploads, customers, anonymous callers and non-video content", async () => {
    expect((await upload(tok.finance, fakeMp4())).status).toBe(403);
    expect((await upload(customerToken, fakeMp4())).status).toBe(401);
    const anon = await request(app).post("/api/admin/claims/C-CCTV-1/cctv").attach("file", fakeMp4(), "a.mp4");
    expect(anon.status).toBe(401);

    const before = mem.cctvEvidences.length;
    const html = await upload(tok.ops, Buffer.from("<html><script>alert(1)</script></html>".repeat(10)), "evil.mp4");
    expect(html.status).toBe(400);
    expect(mem.cctvEvidences.length).toBe(before);

    const badDate = await request(app)
      .post("/api/admin/claims/C-CCTV-1/cctv")
      .set("Authorization", `Bearer ${tok.ops}`)
      .field("recordedAt", "not-a-date")
      .attach("file", fakeMp4(), "x.mp4");
    expect(badDate.status).toBe(400);
    expect(mem.cctvEvidences.length).toBe(before);
  });

  it("enforces the size cap and leaves nothing behind", async () => {
    const prev = process.env.CCTV_MAX_UPLOAD_MB;
    process.env.CCTV_MAX_UPLOAD_MB = "0.05"; // ~52 KB
    try {
      const before = mem.cctvEvidences.length;
      const filesBefore = fs.existsSync(path.join(UPLOADS, "cctv")) ? fs.readdirSync(path.join(UPLOADS, "cctv")).length : 0;
      const res = await upload(tok.ops, fakeMp4(200_000));
      expect(res.status).toBe(413);
      expect(mem.cctvEvidences.length).toBe(before);
      const filesAfter = fs.existsSync(path.join(UPLOADS, "cctv")) ? fs.readdirSync(path.join(UPLOADS, "cctv")).length : 0;
      expect(filesAfter).toBe(filesBefore);
    } finally {
      if (prev === undefined) delete process.env.CCTV_MAX_UPLOAD_MB;
      else process.env.CCTV_MAX_UPLOAD_MB = prev;
    }
  });

  it("streams footage via signed URL with HTTP Range support; rejects tampered/expired links", async () => {
    const list = await request(app).get("/api/admin/claims/C-CCTV-1/cctv").set("Authorization", `Bearer ${tok.ops}`);
    const item = list.body.items.find((i: any) => i.sizeBytes === 200_000);
    const full = await request(app).get(item.streamUrl).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    expect(full.status).toBe(200);
    expect(full.headers["accept-ranges"]).toBe("bytes");
    expect(full.headers["content-type"]).toBe("video/mp4");
    expect((full.body as Buffer).length).toBe(200_000);

    const part = await request(app).get(item.streamUrl).set("Range", "bytes=100-199");
    expect(part.status).toBe(206);
    expect(part.headers["content-range"]).toBe("bytes 100-199/200000");
    expect(part.headers["content-length"]).toBe("100");

    const dl = await request(app).get(item.downloadUrl);
    expect(dl.headers["content-disposition"]).toMatch(/^attachment; filename="cctv-C-CCTV-1-/);

    const tampered = item.streamUrl.replace(/sig=([0-9a-f])/, (_m: string, c: string) => `sig=${c === "a" ? "b" : "a"}`);
    expect((await request(app).get(tampered)).status).toBe(401);
    const expired = `/api/cctv/${item.id}?exp=1&sig=${"0".repeat(64)}`;
    expect((await request(app).get(expired)).status).toBe(401);
    // CCTV keys are never reachable through the customer-facing /api/files route
    const row = mem.cctvEvidences.find((r) => r.id === item.id);
    expect((await request(app).get(`/api/files/${row.storageKey}`).set("Authorization", `Bearer ${customerToken}`)).status).toBe(404);
  });

  it("only admin/owner can delete footage; deletion removes the stored object", async () => {
    const row = mem.cctvEvidences[0];
    expect((await request(app).delete(`/api/admin/claims/C-CCTV-1/cctv/${row.id}`).set("Authorization", `Bearer ${tok.ops}`)).status).toBe(403);
    const del = await request(app).delete(`/api/admin/claims/C-CCTV-1/cctv/${row.id}`).set("Authorization", `Bearer ${tok.admin}`);
    expect(del.status).toBe(200);
    expect(mem.cctvEvidences.some((r) => r.id === row.id)).toBe(false);
    expect(fs.existsSync(path.resolve(UPLOADS, row.storageKey))).toBe(false);
    expect(mem.auditLogs.some((a) => a.action === "CCTV_DELETE")).toBe(true);
  });

  it("retention purges footage of anonymised tickets", async () => {
    const remaining = mem.cctvEvidences.filter((r) => r.complaintId === "C-CCTV-1");
    expect(remaining.length).toBeGreaterThan(0);
    const c = mem.complaints.find((x) => x.id === "C-CCTV-1");
    c.status = "RESOLVED";
    await runRetention(mem as any, new Date(Date.now() + 3 * 365 * 24 * 3600 * 1000));
    expect(mem.cctvEvidences.filter((r) => r.complaintId === "C-CCTV-1").length).toBe(0);
    for (const r of remaining) expect(fs.existsSync(path.resolve(UPLOADS, r.storageKey))).toBe(false);
  });
});

describe("R2-only media policy", () => {
  it("never writes media to local disk outside tests / explicit dev opt-in", async () => {
    const env = { ...process.env };
    try {
      for (const k of ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]) delete process.env[k];
      process.env.NODE_ENV = "development";
      delete process.env.ALLOW_LOCAL_STORAGE_FALLBACK;
      expect(localStorageAllowed()).toBe(false);
      await expect(uploadFile(Buffer.from("%PDF-1.4"), "application/pdf", "media")).rejects.toBeInstanceOf(StorageUnavailableError);
      process.env.ALLOW_LOCAL_STORAGE_FALLBACK = "true";
      expect(localStorageAllowed()).toBe(true);
    } finally {
      process.env = env;
    }
  });
});
