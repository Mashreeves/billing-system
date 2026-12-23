-- AlterEnum: Add OWNER and STAFF production roles while preserving legacy values
ALTER TYPE "AdminRole" ADD VALUE IF NOT EXISTS 'OWNER';
ALTER TYPE "AdminRole" ADD VALUE IF NOT EXISTS 'STAFF';
