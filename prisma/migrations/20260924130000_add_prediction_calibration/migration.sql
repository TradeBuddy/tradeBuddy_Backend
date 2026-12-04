-- Prediction calibration inputs on OpportunitySnapshot: what was predicted
-- at generation, and where the underlying settled.
ALTER TABLE "OpportunitySnapshot" ADD COLUMN "probabilityOfProfit" DOUBLE PRECISION;
ALTER TABLE "OpportunitySnapshot" ADD COLUMN "predictedDirection" TEXT;
ALTER TABLE "OpportunitySnapshot" ADD COLUMN "predictedProbabilityUp" DOUBLE PRECISION;
ALTER TABLE "OpportunitySnapshot" ADD COLUMN "spotAtSettlement" DECIMAL(12,2);

CREATE INDEX "OpportunitySnapshot_outcomeStatus_closedAt_idx" ON "OpportunitySnapshot"("outcomeStatus", "closedAt");
