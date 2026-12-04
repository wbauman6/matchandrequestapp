-- Half-price matching for the weekly drop and daily catch-up.
--
-- Drop work is not time-sensitive, so it goes through Anthropic's Message
-- Batches API (50% off) instead of one call at a time. A batch is submitted on
-- one drain run and collected on a later one; this table remembers what each
-- request inside a batch was about so the answers can be written back.
-- Additive and idempotent. Apply with:
--   node scripts/apply-sql.mjs prisma/migrations/20261204_ai_batch/migration.sql

CREATE TABLE IF NOT EXISTS "AiBatch" (
  "id"           TEXT NOT NULL,
  "shop"         TEXT NOT NULL,
  "anthropicId"  TEXT,
  -- submitting | submitted | done | failed
  "status"       TEXT NOT NULL DEFAULT 'submitting',
  "critical"     BOOLEAN NOT NULL DEFAULT false,
  -- custom_id -> { requestId, candidates: [{ productId, title, price, hash, image, sim }] }
  "items"        JSONB NOT NULL,
  -- ProductQueue row ids held (status 'batched') until the batch is collected
  "rowIds"       JSONB NOT NULL,
  "requestCount" INTEGER NOT NULL DEFAULT 0,
  "note"         TEXT,
  "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "collectedAt"  TIMESTAMP(3),
  "updatedAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AiBatch_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "AiBatch_shop_status_idx" ON "AiBatch"("shop", "status");
