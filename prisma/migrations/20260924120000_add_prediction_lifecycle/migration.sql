-- Prediction lifecycle on OpportunitySnapshot: versioned predictions,
-- validation timestamps and persisted invalidation.
ALTER TABLE "OpportunitySnapshot" ADD COLUMN "predictionKey" TEXT;
ALTER TABLE "OpportunitySnapshot" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "OpportunitySnapshot" ADD COLUMN "lastValidatedAt" TIMESTAMP(3);
ALTER TABLE "OpportunitySnapshot" ADD COLUMN "invalidatedAt" TIMESTAMP(3);
ALTER TABLE "OpportunitySnapshot" ADD COLUMN "invalidationReason" TEXT;
ALTER TABLE "OpportunitySnapshot" ADD COLUMN "dataQualityScore" DOUBLE PRECISION;

CREATE INDEX "OpportunitySnapshot_predictionKey_version_idx" ON "OpportunitySnapshot"("predictionKey", "version");
CREATE INDEX "OpportunitySnapshot_invalidatedAt_status_idx" ON "OpportunitySnapshot"("invalidatedAt", "status");
