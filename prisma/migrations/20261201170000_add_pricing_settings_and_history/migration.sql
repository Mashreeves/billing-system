-- CreateEnum
CREATE TYPE "PricingMode" AS ENUM ('FIXED', 'HOURLY');

-- AlterTable: additive pricing mode & discount on packages (keeps all existing package prices untouched)
ALTER TABLE "packages"
  ADD COLUMN "pricing_mode" "PricingMode" NOT NULL DEFAULT 'FIXED',
  ADD COLUMN "discount_percent" DOUBLE PRECISION NOT NULL DEFAULT 0;

-- AlterTable: additive requested duration on transactions for custom "Buy by the hour" purchases
ALTER TABLE "transactions"
  ADD COLUMN "requested_duration_minutes" INTEGER;

-- CreateTable: singleton portal display & hourly pricing settings
CREATE TABLE "pricing_settings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "show_speed_on_portal" BOOLEAN NOT NULL DEFAULT false,
    "base_hourly_rate_kes" INTEGER NOT NULL DEFAULT 10,
    "rounding_step_kes" INTEGER NOT NULL DEFAULT 1,
    "minimum_charge_kes" INTEGER NOT NULL DEFAULT 5,
    "buy_by_hour_enabled" BOOLEAN NOT NULL DEFAULT false,
    "buy_by_hour_min_hours" INTEGER NOT NULL DEFAULT 1,
    "buy_by_hour_max_hours" INTEGER NOT NULL DEFAULT 24,
    "buy_by_hour_router_profile" TEXT NOT NULL DEFAULT 'pkg-1hr-5m',
    "buy_by_hour_download_speed_kbps" INTEGER NOT NULL DEFAULT 5120,
    "buy_by_hour_upload_speed_kbps" INTEGER NOT NULL DEFAULT 2048,
    "buy_by_hour_max_devices" INTEGER NOT NULL DEFAULT 1,
    "updated_by_admin_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pricing_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable: immutable price & portal pricing settings change history
CREATE TABLE "price_history" (
    "id" TEXT NOT NULL,
    "admin_id" TEXT,
    "admin_email" TEXT,
    "admin_name" TEXT,
    "entity_type" TEXT NOT NULL,
    "package_id" TEXT,
    "package_code" TEXT,
    "package_name" TEXT,
    "summary" TEXT NOT NULL,
    "old_values" JSONB NOT NULL,
    "new_values" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "price_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable: administrative audit log
CREATE TABLE "admin_audit_logs" (
    "id" TEXT NOT NULL,
    "admin_id" TEXT,
    "admin_email" TEXT,
    "action" TEXT NOT NULL,
    "target_type" TEXT NOT NULL,
    "target_id" TEXT,
    "metadata" JSONB,
    "ip_address" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_audit_logs_pkey" PRIMARY KEY ("id")
);

-- Seed default singleton settings row if not present
INSERT INTO "pricing_settings" ("id") VALUES ('default') ON CONFLICT ("id") DO NOTHING;

-- CreateIndex
CREATE INDEX "price_history_created_at_idx" ON "price_history"("created_at");
CREATE INDEX "price_history_package_id_created_at_idx" ON "price_history"("package_id", "created_at");
CREATE INDEX "price_history_admin_id_created_at_idx" ON "price_history"("admin_id", "created_at");

CREATE INDEX "admin_audit_logs_created_at_idx" ON "admin_audit_logs"("created_at");
CREATE INDEX "admin_audit_logs_action_created_at_idx" ON "admin_audit_logs"("action", "created_at");
CREATE INDEX "admin_audit_logs_admin_id_created_at_idx" ON "admin_audit_logs"("admin_id", "created_at");

-- AddForeignKey
ALTER TABLE "price_history" ADD CONSTRAINT "price_history_admin_id_fkey"
  FOREIGN KEY ("admin_id") REFERENCES "admin_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "price_history" ADD CONSTRAINT "price_history_package_id_fkey"
  FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "admin_audit_logs" ADD CONSTRAINT "admin_audit_logs_admin_id_fkey"
  FOREIGN KEY ("admin_id") REFERENCES "admin_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
