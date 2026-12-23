-- Stage F: SMS Notifications settings, delivery status ledger, and session expiry reminder tracking.
-- Strictly additive migration: preserves all existing data and financial records.

CREATE TYPE "SmsCategory" AS ENUM (
  'RECEIPT',
  'EXPIRY_REMINDER',
  'DEVICE_SWITCH_OTP',
  'TETHER_WARNING',
  'TEST'
);

CREATE TYPE "SmsDeliveryStatus" AS ENUM (
  'SENT',
  'FAILED',
  'SKIPPED'
);

CREATE TYPE "NotificationLanguage" AS ENUM (
  'EN',
  'SW'
);

ALTER TABLE "sessions"
  ADD COLUMN IF NOT EXISTS "expiry_reminder_sent_at" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS "notification_settings" (
  "id" TEXT NOT NULL DEFAULT 'default',
  "sms_enabled" BOOLEAN NOT NULL DEFAULT true,
  "default_language" "NotificationLanguage" NOT NULL DEFAULT 'EN',
  "receipts_enabled" BOOLEAN NOT NULL DEFAULT true,
  "expiry_reminders_enabled" BOOLEAN NOT NULL DEFAULT true,
  "expiry_reminder_minutes" INTEGER NOT NULL DEFAULT 10,
  "otp_enabled" BOOLEAN NOT NULL DEFAULT true,
  "tether_warnings_enabled" BOOLEAN NOT NULL DEFAULT false,
  "updated_by_admin_id" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "notification_settings_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "sms_notifications" (
  "id" TEXT NOT NULL,
  "category" "SmsCategory" NOT NULL,
  "language" "NotificationLanguage" NOT NULL DEFAULT 'EN',
  "phone" TEXT NOT NULL,
  "message" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "status" "SmsDeliveryStatus" NOT NULL,
  "provider_message_id" TEXT,
  "provider_status_code" INTEGER,
  "provider_status_text" TEXT,
  "cost" TEXT,
  "error_message" TEXT,
  "transaction_id" TEXT,
  "session_id" TEXT,
  "sent_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "sms_notifications_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "sessions_status_expiry_reminder_sent_at_expires_at_idx"
  ON "sessions"("status", "expiry_reminder_sent_at", "expires_at");

CREATE INDEX IF NOT EXISTS "sms_notifications_category_created_at_idx"
  ON "sms_notifications"("category", "created_at");

CREATE INDEX IF NOT EXISTS "sms_notifications_status_created_at_idx"
  ON "sms_notifications"("status", "created_at");

CREATE INDEX IF NOT EXISTS "sms_notifications_phone_created_at_idx"
  ON "sms_notifications"("phone", "created_at");

CREATE INDEX IF NOT EXISTS "sms_notifications_session_id_category_idx"
  ON "sms_notifications"("session_id", "category");

CREATE INDEX IF NOT EXISTS "sms_notifications_transaction_id_category_idx"
  ON "sms_notifications"("transaction_id", "category");

CREATE INDEX IF NOT EXISTS "sms_notifications_created_at_idx"
  ON "sms_notifications"("created_at");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'sms_notifications_transaction_id_fkey'
  ) THEN
    ALTER TABLE "sms_notifications"
      ADD CONSTRAINT "sms_notifications_transaction_id_fkey"
      FOREIGN KEY ("transaction_id") REFERENCES "transactions"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'sms_notifications_session_id_fkey'
  ) THEN
    ALTER TABLE "sms_notifications"
      ADD CONSTRAINT "sms_notifications_session_id_fkey"
      FOREIGN KEY ("session_id") REFERENCES "sessions"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
