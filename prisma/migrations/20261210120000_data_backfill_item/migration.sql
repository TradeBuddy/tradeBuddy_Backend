-- CreateTable
CREATE TABLE "DataBackfillItem" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "underlying" TEXT NOT NULL,
    "expiry" TEXT,
    "status" TEXT NOT NULL,
    "rows" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DataBackfillItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DataBackfillItem_key_key" ON "DataBackfillItem"("key");

-- CreateIndex
CREATE INDEX "DataBackfillItem_kind_status_idx" ON "DataBackfillItem"("kind", "status");

-- CreateIndex
CREATE INDEX "DataBackfillItem_underlying_expiry_idx" ON "DataBackfillItem"("underlying", "expiry");
