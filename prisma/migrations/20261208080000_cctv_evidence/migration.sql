-- CreateTable
CREATE TABLE "CctvEvidence" (
    "id" TEXT NOT NULL,
    "complaintId" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" BIGINT NOT NULL,
    "originalName" TEXT,
    "camera" TEXT,
    "recordedAt" TIMESTAMP(3),
    "note" TEXT,
    "uploadedById" TEXT,
    "uploadedByName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CctvEvidence_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CctvEvidence_storageKey_key" ON "CctvEvidence"("storageKey");

-- CreateIndex
CREATE INDEX "CctvEvidence_complaintId_createdAt_idx" ON "CctvEvidence"("complaintId", "createdAt");

-- AddForeignKey
ALTER TABLE "CctvEvidence" ADD CONSTRAINT "CctvEvidence_complaintId_fkey" FOREIGN KEY ("complaintId") REFERENCES "Complaint"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CctvEvidence" ADD CONSTRAINT "CctvEvidence_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "StaffUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Staff-only table: same RLS posture as the rest of the schema (the API connects via the privileged Prisma role).
ALTER TABLE "CctvEvidence" ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public."CctvEvidence" FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public."CctvEvidence" FROM authenticated;
  END IF;
END $$;
