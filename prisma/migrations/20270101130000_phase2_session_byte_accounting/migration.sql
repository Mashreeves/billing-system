-- Additive migration: durable session traffic & uptime accounting columns (bytes_in, bytes_out, acct_session_time).
ALTER TABLE "sessions" ADD COLUMN "bytes_in" BIGINT;
ALTER TABLE "sessions" ADD COLUMN "bytes_out" BIGINT;
ALTER TABLE "sessions" ADD COLUMN "acct_session_time" INTEGER;
