-- Options Radar "What to buy now" signal log: every signal shown, followed with real option prices and its own exits.
-- Additive only.
CREATE TABLE "OptionsRadarSignal" (
    "id" TEXT NOT NULL,
    "signalKey" TEXT NOT NULL,
    "tradeDate" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "experiment" TEXT NOT NULL,
    "optionType" TEXT NOT NULL,
    "instrumentKey" TEXT NOT NULL,
    "contractLabel" TEXT NOT NULL,
    "strike" DOUBLE PRECISION NOT NULL,
    "expiry" TEXT NOT NULL,
    "lotSize" INTEGER NOT NULL,
    "shownAt" TIMESTAMP(3) NOT NULL,
    "entryPremium" DOUBLE PRECISION NOT NULL,
    "indexAtEntry" DOUBLE PRECISION,
    "indexStop" DOUBLE PRECISION,
    "targetPremium" DOUBLE PRECISION,
    "stopPremium" DOUBLE PRECISION,
    "verdict" TEXT,
    "rewardRisk" DOUBLE PRECISION,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "lastPremium" DOUBLE PRECISION,
    "lastPremiumAt" TIMESTAMP(3),
    "peakPremium" DOUBLE PRECISION,
    "exitPremium" DOUBLE PRECISION,
    "exitAt" TIMESTAMP(3),
    "exitReason" TEXT,
    "netPnl" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "OptionsRadarSignal_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "OptionsRadarSignal_signalKey_key" ON "OptionsRadarSignal"("signalKey");
CREATE INDEX "OptionsRadarSignal_tradeDate_symbol_experiment_idx" ON "OptionsRadarSignal"("tradeDate", "symbol", "experiment");
CREATE INDEX "OptionsRadarSignal_status_idx" ON "OptionsRadarSignal"("status");
