-- Futures signal lifecycle & evaluation v2 (additive; existing rows and the immutability trigger are untouched).
-- New issue-time parameters on FuturesPrediction (nullable - older rows keep NULL; nothing is back-filled or invented).
ALTER TABLE "FuturesPrediction"
  ADD COLUMN "setupKey" TEXT,
  ADD COLUMN "entryType" TEXT,
  ADD COLUMN "entryRule" JSONB,
  ADD COLUMN "validUntil" TIMESTAMP(3),
  ADD COLUMN "exitPolicy" JSONB,
  ADD COLUMN "executionModel" JSONB,
  ADD COLUMN "costVersion" TEXT,
  ADD COLUMN "spotAtIssue" DECIMAL(16,4),
  ADD COLUMN "confidence" DOUBLE PRECISION,
  ADD COLUMN "marketRegime" TEXT,
  ADD COLUMN "contractMonth" TEXT,
  ADD COLUMN "lots" INTEGER;
CREATE INDEX "FuturesPrediction_setupKey_idx" ON "FuturesPrediction"("setupKey");
CREATE INDEX "FuturesPrediction_predictedAt_idx" ON "FuturesPrediction"("predictedAt");
CREATE INDEX "FuturesPrediction_instrumentKey_idx" ON "FuturesPrediction"("instrumentKey");

-- One row per ACTIVE setup: the primary key makes concurrent duplicate issuance impossible. Released when terminal.
CREATE TABLE "FuturesActiveSetup" (
    "setupKey" TEXT NOT NULL,
    "predictionId" TEXT NOT NULL,
    "underlying" TEXT NOT NULL,
    "profile" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FuturesActiveSetup_pkey" PRIMARY KEY ("setupKey")
);
CREATE UNIQUE INDEX "FuturesActiveSetup_predictionId_key" ON "FuturesActiveSetup"("predictionId");

-- Mutable evaluation state per signal (engine-versioned; re-runnable idempotently).
CREATE TABLE "FuturesSignalEvaluation" (
    "predictionId" TEXT NOT NULL,
    "lifecycleStatus" TEXT NOT NULL,
    "entryStatus" TEXT NOT NULL,
    "finalOutcome" TEXT NOT NULL,
    "isFinal" BOOLEAN NOT NULL DEFAULT false,
    "reasonCode" TEXT,
    "entryAt" TIMESTAMP(3),
    "entryPrice" DECIMAL(16,4),
    "entryRequested" DECIMAL(16,4),
    "entrySlippage" DECIMAL(16,4),
    "t1Hit" BOOLEAN NOT NULL DEFAULT false, "t1At" TIMESTAMP(3),
    "t2Hit" BOOLEAN NOT NULL DEFAULT false, "t2At" TIMESTAMP(3),
    "t3Hit" BOOLEAN NOT NULL DEFAULT false, "t3At" TIMESTAMP(3),
    "highestTarget" INTEGER NOT NULL DEFAULT 0,
    "exitAt" TIMESTAMP(3),
    "exitPrice" DECIMAL(16,4),
    "exitReason" TEXT,
    "exits" JSONB,
    "holdingMinutes" INTEGER,
    "currentStop" DECIMAL(16,4),
    "lots" INTEGER NOT NULL,
    "lotSize" INTEGER NOT NULL,
    "riskPerUnit" DECIMAL(16,4),
    "riskPerLot" DECIMAL(16,2),
    "totalRisk" DECIMAL(16,2),
    "rrT1" DOUBLE PRECISION, "rrT2" DOUBLE PRECISION, "rrT3" DOUBLE PRECISION,
    "grossPnl" DECIMAL(16,2),
    "charges" DECIMAL(16,2),
    "slippageCost" DECIMAL(16,2),
    "netPnl" DECIMAL(16,2),
    "grossR" DOUBLE PRECISION,
    "netR" DOUBLE PRECISION,
    "mfePoints" DECIMAL(16,4), "maePoints" DECIMAL(16,4),
    "mfePct" DOUBLE PRECISION, "maePct" DOUBLE PRECISION,
    "mfeR" DOUBLE PRECISION, "maeR" DOUBLE PRECISION,
    "mfeAt" TIMESTAMP(3), "maeAt" TIMESTAMP(3),
    "maxUnrealisedProfit" DECIMAL(16,2), "maxUnrealisedLoss" DECIMAL(16,2),
    "dataSource" TEXT,
    "dataTimeframe" TEXT,
    "barsUsed" INTEGER NOT NULL DEFAULT 0,
    "engineVersion" TEXT NOT NULL,
    "executionModelVersion" TEXT,
    "exitPolicyVersion" TEXT,
    "costVersion" TEXT,
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "lastSuccessAt" TIMESTAMP(3),
    "nextRetryAt" TIMESTAMP(3),
    "firstEvaluatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "evaluatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FuturesSignalEvaluation_pkey" PRIMARY KEY ("predictionId")
);
CREATE INDEX "FuturesSignalEvaluation_lifecycleStatus_idx" ON "FuturesSignalEvaluation"("lifecycleStatus");
CREATE INDEX "FuturesSignalEvaluation_finalOutcome_idx" ON "FuturesSignalEvaluation"("finalOutcome");
CREATE INDEX "FuturesSignalEvaluation_evaluatedAt_idx" ON "FuturesSignalEvaluation"("evaluatedAt");
CREATE INDEX "FuturesSignalEvaluation_isFinal_nextRetryAt_idx" ON "FuturesSignalEvaluation"("isFinal", "nextRetryAt");
ALTER TABLE "FuturesSignalEvaluation" ADD CONSTRAINT "FuturesSignalEvaluation_predictionId_fkey" FOREIGN KEY ("predictionId") REFERENCES "FuturesPrediction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Chronological lifecycle events (idempotent: one row per signal + type + time).
CREATE TABLE "FuturesSignalEvent" (
    "id" TEXT NOT NULL,
    "predictionId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "price" DECIMAL(16,4),
    "detail" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FuturesSignalEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "FuturesSignalEvent_predictionId_type_at_key" ON "FuturesSignalEvent"("predictionId", "type", "at");
CREATE INDEX "FuturesSignalEvent_predictionId_at_idx" ON "FuturesSignalEvent"("predictionId", "at");
ALTER TABLE "FuturesSignalEvent" ADD CONSTRAINT "FuturesSignalEvent_predictionId_fkey" FOREIGN KEY ("predictionId") REFERENCES "FuturesPrediction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
