-- Additive migration: multi-site NAS identifier, site grouping, and encrypted RADIUS secret on routers.
ALTER TABLE "routers" ADD COLUMN "nas_identifier" TEXT;
ALTER TABLE "routers" ADD COLUMN "site_id" TEXT;
ALTER TABLE "routers" ADD COLUMN "radius_secret" TEXT;

CREATE UNIQUE INDEX "routers_nas_identifier_key" ON "routers"("nas_identifier");
CREATE INDEX "routers_site_id_idx" ON "routers"("site_id");
