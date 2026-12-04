-- StrategyConfig and OpportunitySnapshot were created outside the migration history (schema pushed straight to the
-- database), yet later migrations alter both - so a fresh database could not be built from migrations (P3018 at
-- 20260917125716). This creates them in their shape before those later migrations. Every statement is guarded, so on
-- a database that already has them (production) it changes nothing.

-- CreateEnum
DO $$ BEGIN
    CREATE TYPE "OpportunityStatus" AS ENUM ('EMERGING', 'WATCH', 'READY', 'WEAKENING', 'INVALIDATED', 'EXPIRED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- CreateEnum
DO $$ BEGIN
    CREATE TYPE "OutcomeStatus" AS ENUM ('PENDING', 'WIN', 'LOSS', 'EXPIRED', 'INVALIDATED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- CreateTable
CREATE TABLE IF NOT EXISTS "StrategyConfig" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL DEFAULT 'DEFAULT',
    "name" TEXT NOT NULL DEFAULT 'Default Strategy Configuration',
    "enabledStrategies" TEXT[] DEFAULT ARRAY['LONG_CALL', 'LONG_PUT', 'BULL_CALL_SPREAD', 'BEAR_PUT_SPREAD', 'LONG_STRADDLE', 'LONG_STRANGLE', 'IRON_CONDOR', 'BUTTERFLY']::TEXT[],
    "minConfidenceReady" DOUBLE PRECISION NOT NULL DEFAULT 80.0,
    "minConfidenceWatch" DOUBLE PRECISION NOT NULL DEFAULT 65.0,
    "minVolume" INTEGER NOT NULL DEFAULT 100,
    "maxBidAskSpreadPercent" DOUBLE PRECISION NOT NULL DEFAULT 10.0,
    "minLiquidityScore" DOUBLE PRECISION NOT NULL DEFAULT 5.0,
    "wingOffset" INTEGER NOT NULL DEFAULT 3,
    "strangleOffset" INTEGER NOT NULL DEFAULT 2,
    "innerWing" INTEGER NOT NULL DEFAULT 2,
    "outerWing" INTEGER NOT NULL DEFAULT 5,
    "butterflyWing" INTEGER NOT NULL DEFAULT 3,
    "vixLowThreshold" DOUBLE PRECISION NOT NULL DEFAULT 12.0,
    "vixHighThreshold" DOUBLE PRECISION NOT NULL DEFAULT 20.0,
    "expirySweetSpotMinDays" INTEGER NOT NULL DEFAULT 7,
    "expirySweetSpotMaxDays" INTEGER NOT NULL DEFAULT 35,
    "scoringWeights" JSONB,
    "isDefault" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StrategyConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "OpportunitySnapshot" (
    "id" TEXT NOT NULL,
    "underlyingSymbol" TEXT NOT NULL,
    "strategy" TEXT NOT NULL,
    "status" "OpportunityStatus" NOT NULL DEFAULT 'WATCH',
    "score" DOUBLE PRECISION NOT NULL,
    "scoreBreakdown" JSONB NOT NULL,
    "regimeCondition" TEXT NOT NULL,
    "regimeSentiment" TEXT NOT NULL,
    "indiaVix" DOUBLE PRECISION,
    "eventRiskLevel" TEXT,
    "eventName" TEXT,
    "legs" JSONB NOT NULL,
    "netPremium" DECIMAL(12,2) NOT NULL,
    "maxLoss" DECIMAL(12,2),
    "maxProfit" DECIMAL(12,2),
    "breakevens" JSONB NOT NULL,
    "riskRewardRatio" DOUBLE PRECISION,
    "spotPriceAtGeneration" DECIMAL(12,2) NOT NULL,
    "expiry" TIMESTAMP(3) NOT NULL,
    "generatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "outcomeStatus" "OutcomeStatus" NOT NULL DEFAULT 'PENDING',
    "realizedPnl" DECIMAL(12,2),
    "maxFavourableExcursion" DECIMAL(12,2),
    "maxAdverseExcursion" DECIMAL(12,2),
    "closedAt" TIMESTAMP(3),
    "outcomeNotes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OpportunitySnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "StrategyConfig_key_key" ON "StrategyConfig"("key");
CREATE INDEX IF NOT EXISTS "OpportunitySnapshot_underlyingSymbol_generatedAt_idx" ON "OpportunitySnapshot"("underlyingSymbol", "generatedAt");
CREATE INDEX IF NOT EXISTS "OpportunitySnapshot_strategy_idx" ON "OpportunitySnapshot"("strategy");
CREATE INDEX IF NOT EXISTS "OpportunitySnapshot_regimeCondition_idx" ON "OpportunitySnapshot"("regimeCondition");
CREATE INDEX IF NOT EXISTS "OpportunitySnapshot_status_idx" ON "OpportunitySnapshot"("status");
CREATE INDEX IF NOT EXISTS "OpportunitySnapshot_outcomeStatus_idx" ON "OpportunitySnapshot"("outcomeStatus");
CREATE INDEX IF NOT EXISTS "OpportunitySnapshot_generatedAt_idx" ON "OpportunitySnapshot"("generatedAt");
