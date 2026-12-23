-- CreateTable
CREATE TABLE "routers" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "driver" TEXT NOT NULL DEFAULT 'mikrotik',
    "host" TEXT NOT NULL,
    "port" INTEGER NOT NULL DEFAULT 8728,
    "username" TEXT,
    "password" TEXT,
    "use_tls" BOOLEAN NOT NULL DEFAULT false,
    "hotspot_server" TEXT NOT NULL DEFAULT 'all',
    "location" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "last_status" TEXT,
    "last_latency_ms" INTEGER,
    "last_checked_at" TIMESTAMP(3),
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "routers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "routers_name_key" ON "routers"("name");

-- CreateIndex
CREATE INDEX "routers_is_active_idx" ON "routers"("is_active");
