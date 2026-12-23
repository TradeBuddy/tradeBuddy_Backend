-- CreateTable
CREATE TABLE "AiSettings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "apiKeyEnc" TEXT,
    "keyHint" TEXT,
    "model" TEXT,
    "mode" TEXT NOT NULL DEFAULT 'OFF',
    "refreshMinutes" INTEGER NOT NULL DEFAULT 15,
    "maxReviewsPerHour" INTEGER NOT NULL DEFAULT 60,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AiSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiSignalReview" (
    "id" TEXT NOT NULL,
    "market" TEXT NOT NULL,
    "underlying" TEXT NOT NULL,
    "strategy" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "ruleStatus" TEXT NOT NULL,
    "verdict" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "applied" BOOLEAN NOT NULL,
    "referencePrice" DOUBLE PRECISION,
    "model" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiSignalReview_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AiSignalReview_createdAt_idx" ON "AiSignalReview"("createdAt");

-- CreateIndex
CREATE INDEX "AiSignalReview_underlying_createdAt_idx" ON "AiSignalReview"("underlying", "createdAt");
