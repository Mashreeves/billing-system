-- Stage E: Real MikroTik multi-router & Hotspot (tethering) detection tables & columns.
-- Strictly additive migration: preserves all existing data and financial records.

CREATE TYPE "TetherAction" AS ENUM (
  'WARNED',
  'SUSPENDED',
  'BLOCKED',
  'RESTORED',
  'FLAGGED_REVIEW',
  'FLAG_CLEARED'
);

ALTER TABLE "sessions"
  ADD COLUMN IF NOT EXISTS "tether_strikes" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "is_suspended_for_tether" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "tether_suspended_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "tether_suspended_until" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "flagged_for_review" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "flagged_reason" TEXT,
  ADD COLUMN IF NOT EXISTS "flagged_at" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS "tether_events" (
  "id" TEXT NOT NULL,
  "session_id" TEXT NOT NULL,
  "router_id" TEXT,
  "mac_address" TEXT NOT NULL,
  "ip_address" TEXT,
  "policy" TEXT NOT NULL,
  "action" "TetherAction" NOT NULL,
  "strike_number" INTEGER NOT NULL DEFAULT 0,
  "detected_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "restored_at" TIMESTAMP(3),
  "details" JSONB,
  CONSTRAINT "tether_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "sessions_flagged_for_review_status_idx"
  ON "sessions"("flagged_for_review", "status");

CREATE INDEX IF NOT EXISTS "sessions_is_suspended_for_tether_tether_suspended_until_idx"
  ON "sessions"("is_suspended_for_tether", "tether_suspended_until");

CREATE INDEX IF NOT EXISTS "tether_events_session_id_detected_at_idx"
  ON "tether_events"("session_id", "detected_at");

CREATE INDEX IF NOT EXISTS "tether_events_mac_address_detected_at_idx"
  ON "tether_events"("mac_address", "detected_at");

CREATE INDEX IF NOT EXISTS "tether_events_action_detected_at_idx"
  ON "tether_events"("action", "detected_at");

CREATE INDEX IF NOT EXISTS "tether_events_detected_at_idx"
  ON "tether_events"("detected_at");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tether_events_session_id_fkey'
  ) THEN
    ALTER TABLE "tether_events"
      ADD CONSTRAINT "tether_events_session_id_fkey"
      FOREIGN KEY ("session_id") REFERENCES "sessions"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tether_events_router_id_fkey'
  ) THEN
    ALTER TABLE "tether_events"
      ADD CONSTRAINT "tether_events_router_id_fkey"
      FOREIGN KEY ("router_id") REFERENCES "routers"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
