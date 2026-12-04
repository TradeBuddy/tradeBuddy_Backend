-- CreateTable
CREATE TABLE "RadarAlert" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "underlyingSymbol" TEXT NOT NULL,
    "strategy" TEXT,
    "previousState" TEXT,
    "newState" TEXT,
    "confidenceScore" DOUBLE PRECISION,
    "scoreShift" DOUBLE PRECISION,
    "message" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RadarAlert_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RadarAlert_createdAt_idx" ON "RadarAlert"("createdAt");
