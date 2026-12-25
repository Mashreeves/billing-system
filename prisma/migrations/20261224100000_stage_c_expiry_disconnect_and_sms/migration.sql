-- Stage C: Automatic disconnect on expiry, ended_reason tracking, and optional expiry SMS switch
-- Strictly additive; preserves all existing rows and data.

ALTER TABLE "sessions"
  ADD COLUMN IF NOT EXISTS "ended_reason" TEXT,
  ADD COLUMN IF NOT EXISTS "expiry_sms_sent_at" TIMESTAMP(3);

ALTER TABLE "notification_settings"
  ADD COLUMN IF NOT EXISTS "expiry_sms_enabled" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS "sessions_mac_address_status_ended_at_idx"
  ON "sessions" ("mac_address", "status", "ended_at");
