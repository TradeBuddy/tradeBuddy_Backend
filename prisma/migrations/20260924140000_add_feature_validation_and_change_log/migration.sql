-- Gated-feature validation verdicts and the structured prediction change log.
CREATE TABLE "FeatureValidation" (
    "id" TEXT NOT NULL,
    "feature" TEXT NOT NULL,
    "verdict" TEXT NOT NULL,
    "recommendedWeight" DOUBLE PRECISION NOT NULL,
    "appliedWeight" DOUBLE PRECISION,
    "appliedAt" TIMESTAMP(3),
    "appliedBy" TEXT,
    "metrics" JSONB NOT NULL,
    "underlyingSymbol" TEXT NOT NULL,
    "periodFrom" TIMESTAMP(3) NOT NULL,
    "periodTo" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FeatureValidation_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "FeatureValidation_feature_createdAt_idx" ON "FeatureValidation"("feature", "createdAt");

CREATE TABLE "PredictionChangeLog" (
    "id" TEXT NOT NULL,
    "predictionKey" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "underlyingSymbol" TEXT NOT NULL,
    "strategy" TEXT NOT NULL,
    "fromStatus" TEXT,
    "toStatus" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "reasons" JSONB NOT NULL,
    "changes" JSONB NOT NULL,
    "confidenceBefore" DOUBLE PRECISION,
    "confidenceAfter" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PredictionChangeLog_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "PredictionChangeLog_underlyingSymbol_createdAt_idx" ON "PredictionChangeLog"("underlyingSymbol", "createdAt");
CREATE INDEX "PredictionChangeLog_predictionKey_version_idx" ON "PredictionChangeLog"("predictionKey", "version");

-- Lifecycle states for opportunity decay and event pauses.
ALTER TYPE "OpportunityStatus" ADD VALUE IF NOT EXISTS 'DECAYING';
ALTER TYPE "OpportunityStatus" ADD VALUE IF NOT EXISTS 'PAUSED';
