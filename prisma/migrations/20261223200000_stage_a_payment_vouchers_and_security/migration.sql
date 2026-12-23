-- Additive migration for Stage A: Post-payment voucher codes, HMAC-SHA256 peppered
-- storage, security/lockout event logging, and SMS OTP lost-code replacement.
-- Preserves 100% of existing data.

-- 1. Create VoucherSource enum
CREATE TYPE "VoucherSource" AS ENUM ('ADMIN_BATCH', 'PAYMENT');

-- 2. Extend existing VoucherStatus & SmsCategory enums additively
ALTER TYPE "VoucherStatus" ADD VALUE IF NOT EXISTS 'ACTIVE';
ALTER TYPE "VoucherStatus" ADD VALUE IF NOT EXISTS 'EXPIRED';
ALTER TYPE "VoucherStatus" ADD VALUE IF NOT EXISTS 'REVOKED';
ALTER TYPE "VoucherStatus" ADD VALUE IF NOT EXISTS 'REPLACED';

ALTER TYPE "SmsCategory" ADD VALUE IF NOT EXISTS 'VOUCHER_CODE';
ALTER TYPE "SmsCategory" ADD VALUE IF NOT EXISTS 'SESSION_EXPIRED';

-- 3. Extend vouchers table additively (all nullable or defaulted)
ALTER TABLE "vouchers"
  ADD COLUMN "source" "VoucherSource" NOT NULL DEFAULT 'ADMIN_BATCH',
  ADD COLUMN "code_last4" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "transaction_id" TEXT,
  ADD COLUMN "customer_id" TEXT,
  ADD COLUMN "bound_session_id" TEXT,
  ADD COLUMN "bound_mac_address" TEXT,
  ADD COLUMN "bound_phone" TEXT,
  ADD COLUMN "replaced_by_voucher_id" TEXT,
  ADD COLUMN "issued_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "issued_code_shown_at" TIMESTAMP(3),
  ADD COLUMN "revoked_at" TIMESTAMP(3),
  ADD COLUMN "revoked_reason" TEXT,
  ADD COLUMN "revoked_by_admin_id" TEXT;

-- Strict uniqueness: at most ONE voucher may ever be issued directly for a paid Transaction
CREATE UNIQUE INDEX "vouchers_transaction_id_key" ON "vouchers"("transaction_id");

CREATE INDEX "vouchers_source_status_created_at_idx" ON "vouchers"("source", "status", "created_at");
CREATE INDEX "vouchers_bound_session_id_idx" ON "vouchers"("bound_session_id");
CREATE INDEX "vouchers_bound_mac_address_idx" ON "vouchers"("bound_mac_address");
CREATE INDEX "vouchers_bound_phone_idx" ON "vouchers"("bound_phone");
CREATE INDEX "vouchers_code_last4_idx" ON "vouchers"("code_last4");

ALTER TABLE "vouchers"
  ADD CONSTRAINT "vouchers_transaction_id_fkey"
  FOREIGN KEY ("transaction_id") REFERENCES "transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "vouchers"
  ADD CONSTRAINT "vouchers_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "vouchers"
  ADD CONSTRAINT "vouchers_bound_session_id_fkey"
  FOREIGN KEY ("bound_session_id") REFERENCES "sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 4. Security event ledger for failed voucher redemptions & escalating lockouts (never stores plain codes)
CREATE TABLE "voucher_security_events" (
  "id" TEXT NOT NULL,
  "event_type" TEXT NOT NULL,
  "scope" TEXT,
  "ip_address" TEXT,
  "mac_address" TEXT,
  "phone" TEXT,
  "failure_count" INTEGER NOT NULL DEFAULT 0,
  "lockout_seconds" INTEGER NOT NULL DEFAULT 0,
  "lockout_level" INTEGER NOT NULL DEFAULT 0,
  "reason" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "voucher_security_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "voucher_security_events_event_type_created_at_idx" ON "voucher_security_events"("event_type", "created_at");
CREATE INDEX "voucher_security_events_ip_address_created_at_idx" ON "voucher_security_events"("ip_address", "created_at");
CREATE INDEX "voucher_security_events_mac_address_created_at_idx" ON "voucher_security_events"("mac_address", "created_at");
CREATE INDEX "voucher_security_events_created_at_idx" ON "voucher_security_events"("created_at");

-- 5. Short-lived SMS OTP challenges for "Lost your code?" replacement issuance
CREATE TABLE "voucher_recovery_otps" (
  "id" TEXT NOT NULL,
  "session_id" TEXT NOT NULL,
  "voucher_id" TEXT,
  "phone" TEXT NOT NULL,
  "mac_address" TEXT NOT NULL,
  "code_hash" TEXT NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "max_attempts" INTEGER NOT NULL DEFAULT 5,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "consumed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "voucher_recovery_otps_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "voucher_recovery_otps_phone_created_at_idx" ON "voucher_recovery_otps"("phone", "created_at");
CREATE INDEX "voucher_recovery_otps_session_id_created_at_idx" ON "voucher_recovery_otps"("session_id", "created_at");
CREATE INDEX "voucher_recovery_otps_expires_at_idx" ON "voucher_recovery_otps"("expires_at");

ALTER TABLE "voucher_recovery_otps"
  ADD CONSTRAINT "voucher_recovery_otps_session_id_fkey"
  FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
