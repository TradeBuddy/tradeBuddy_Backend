-- A3 testable: the prediction engine's reading when each signal was logged (direction, confidence, probability up,
-- when it was produced). "NONE" = no reading within the configured age; NULL = logged before this column existed.
-- Additive only.
ALTER TABLE "OptionsRadarSignal" ADD COLUMN "predictionDirection" TEXT;
ALTER TABLE "OptionsRadarSignal" ADD COLUMN "predictionConfidence" DOUBLE PRECISION;
ALTER TABLE "OptionsRadarSignal" ADD COLUMN "predictionProbabilityUp" DOUBLE PRECISION;
ALTER TABLE "OptionsRadarSignal" ADD COLUMN "predictionAt" TIMESTAMP(3);
