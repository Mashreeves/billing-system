-- Additive migration for Stage C: Live Admin Dashboard, Router Presence Sync,
-- Forced Staff Password Rotation, and Dashboard Filter/Sort Performance Indexes.
-- Keeps all existing data intact.

-- AlterTable: sessions (presence tracking, revoke reason, router link)
ALTER TABLE "sessions"
  ADD COLUMN "last_seen_at" TIMESTAMP(3),
  ADD COLUMN "is_online" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "revoke_reason" TEXT,
  ADD COLUMN "router_id" TEXT;

-- AlterTable: transactions (router link, operator attention note)
ALTER TABLE "transactions"
  ADD COLUMN "router_id" TEXT,
  ADD COLUMN "attention_note" TEXT;

-- AlterTable: admin_users (explicit forced password rotation flag for staff creation/reset)
ALTER TABLE "admin_users"
  ADD COLUMN "must_change_password" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex: dashboard presence, filter, and aggregation indexes
CREATE INDEX "sessions_status_is_online_last_seen_at_idx" ON "sessions"("status", "is_online", "last_seen_at");
CREATE INDEX "sessions_router_id_status_idx" ON "sessions"("router_id", "status");
CREATE INDEX "transactions_customer_id_status_created_at_idx" ON "transactions"("customer_id", "status", "created_at");
CREATE INDEX "transactions_package_id_status_created_at_idx" ON "transactions"("package_id", "status", "created_at");
CREATE INDEX "transactions_router_id_status_created_at_idx" ON "transactions"("router_id", "status", "created_at");
CREATE INDEX "customers_created_at_idx" ON "customers"("created_at");

-- AddForeignKey
ALTER TABLE "sessions"
  ADD CONSTRAINT "sessions_router_id_fkey"
  FOREIGN KEY ("router_id") REFERENCES "routers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "transactions"
  ADD CONSTRAINT "transactions_router_id_fkey"
  FOREIGN KEY ("router_id") REFERENCES "routers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
