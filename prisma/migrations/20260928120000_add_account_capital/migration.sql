-- Radar spec §9: position sizing from the user's own account capital.
ALTER TABLE "User" ADD COLUMN "accountCapital" DOUBLE PRECISION;
ALTER TABLE "User" ADD COLUMN "maxRiskPerTradePercent" DOUBLE PRECISION NOT NULL DEFAULT 1;
