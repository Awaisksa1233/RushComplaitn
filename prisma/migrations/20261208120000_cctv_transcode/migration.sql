-- AlterTable: background H.264/MP4 conversion state for CCTV footage.
ALTER TABLE "CctvEvidence" ADD COLUMN "processingStatus" TEXT NOT NULL DEFAULT 'READY';
ALTER TABLE "CctvEvidence" ADD COLUMN "processingError" TEXT;

-- Existing footage is re-checked once on next boot (already-playable files are skipped by ffprobe).
UPDATE "CctvEvidence" SET "processingStatus" = 'PENDING';
