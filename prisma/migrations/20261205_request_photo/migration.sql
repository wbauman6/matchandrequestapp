-- One reference photo per request (a picture of the piece the customer
-- wants). For staff to look at only; never used for matching.
-- Additive and idempotent. Deleted with its request. Apply with:
--   node scripts/apply-sql.mjs prisma/migrations/20261205_request_photo/migration.sql

CREATE TABLE IF NOT EXISTS "RequestPhoto" (
  "id"        TEXT NOT NULL,
  "shop"      TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "mimeType"  TEXT NOT NULL,
  -- base64 text, not BYTEA: Prisma's WASM/driver-adapter engine refuses
  -- binary columns ("invalid type: byte array"), and text works on every engine.
  "data"      TEXT NOT NULL,
  "byteSize"  INTEGER NOT NULL,
  -- "staff" (iPad) | "customer" (website form)
  "source"    TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RequestPhoto_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "RequestPhoto_requestId_key" ON "RequestPhoto"("requestId");
CREATE INDEX IF NOT EXISTS "RequestPhoto_shop_idx" ON "RequestPhoto"("shop");

DO $$ BEGIN
  ALTER TABLE "RequestPhoto"
    ADD CONSTRAINT "RequestPhoto_requestId_fkey"
    FOREIGN KEY ("requestId") REFERENCES "Request"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- First version of this table used BYTEA (empty when changed). Bring it to TEXT.
DO $$ BEGIN
  IF (SELECT data_type FROM information_schema.columns
      WHERE table_name = 'RequestPhoto' AND column_name = 'data') = 'bytea' THEN
    ALTER TABLE "RequestPhoto" ALTER COLUMN "data" TYPE TEXT USING encode("data", 'base64');
  END IF;
END $$;
