-- CreateEnum
CREATE TYPE "VoucherStatus" AS ENUM ('UNUSED', 'REDEEMED', 'CANCELLED');

-- AlterTable
ALTER TABLE "sessions" ADD COLUMN     "voucher_id" TEXT,
ALTER COLUMN "transaction_id" DROP NOT NULL,
ALTER COLUMN "customer_id" DROP NOT NULL;

-- CreateTable
CREATE TABLE "vouchers" (
    "id" TEXT NOT NULL,
    "batch_id" TEXT,
    "code_hash" TEXT NOT NULL,
    "code_prefix" TEXT NOT NULL,
    "package_id" TEXT NOT NULL,
    "status" "VoucherStatus" NOT NULL DEFAULT 'UNUSED',
    "expires_at" TIMESTAMP(3),
    "redeemed_at" TIMESTAMP(3),
    "redeemed_by_mac" TEXT,
    "created_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vouchers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "vouchers_code_hash_key" ON "vouchers"("code_hash");

-- CreateIndex
CREATE INDEX "vouchers_status_expires_at_idx" ON "vouchers"("status", "expires_at");

-- CreateIndex
CREATE INDEX "vouchers_batch_id_idx" ON "vouchers"("batch_id");

-- CreateIndex
CREATE INDEX "vouchers_package_id_idx" ON "vouchers"("package_id");

-- CreateIndex
CREATE UNIQUE INDEX "sessions_voucher_id_key" ON "sessions"("voucher_id");

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_voucher_id_fkey" FOREIGN KEY ("voucher_id") REFERENCES "vouchers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vouchers" ADD CONSTRAINT "vouchers_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
