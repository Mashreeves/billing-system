-- AlterTable: track device switch count and last switch timestamp on sessions
ALTER TABLE "sessions"
  ADD COLUMN "switch_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "last_switched_at" TIMESTAMP(3);

-- CreateTable: short-lived SMS OTP challenges for switching a bound session to another MAC
CREATE TABLE "device_switch_otps" (
    "id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "from_mac_address" TEXT NOT NULL,
    "to_mac_address" TEXT NOT NULL,
    "code_hash" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 5,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_switch_otps_pkey" PRIMARY KEY ("id")
);

-- CreateTable: immutable audit log for every device switch on a session
CREATE TABLE "device_switch_audits" (
    "id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "transaction_id" TEXT,
    "phone" TEXT,
    "from_mac_address" TEXT NOT NULL,
    "to_mac_address" TEXT NOT NULL,
    "ip_address" TEXT,
    "verification_method" TEXT NOT NULL DEFAULT 'sms_otp',
    "reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_switch_audits_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "device_switch_otps_session_id_created_at_idx" ON "device_switch_otps"("session_id", "created_at");
CREATE INDEX "device_switch_otps_phone_created_at_idx" ON "device_switch_otps"("phone", "created_at");
CREATE INDEX "device_switch_otps_expires_at_idx" ON "device_switch_otps"("expires_at");

CREATE INDEX "device_switch_audits_session_id_created_at_idx" ON "device_switch_audits"("session_id", "created_at");
CREATE INDEX "device_switch_audits_phone_created_at_idx" ON "device_switch_audits"("phone", "created_at");
CREATE INDEX "device_switch_audits_created_at_idx" ON "device_switch_audits"("created_at");

-- AddForeignKey
ALTER TABLE "device_switch_otps" ADD CONSTRAINT "device_switch_otps_session_id_fkey"
  FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "device_switch_audits" ADD CONSTRAINT "device_switch_audits_session_id_fkey"
  FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
