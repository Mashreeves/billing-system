-- Portal Redesign Stage 1:
--   1. Optional admin-controlled Popular badge flag on packages (packages.is_popular)
--   2. Server-side terms acceptance metadata on transactions (terms_version, terms_accepted_at)
-- Strictly additive migration: preserves all existing data.

ALTER TABLE "packages"
  ADD COLUMN IF NOT EXISTS "is_popular" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "transactions"
  ADD COLUMN IF NOT EXISTS "terms_version" TEXT,
  ADD COLUMN IF NOT EXISTS "terms_accepted_at" TIMESTAMP(3);
