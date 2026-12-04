-- CreateTable
CREATE TABLE "FuturesPrediction" (
    "id" TEXT NOT NULL,
    "underlying" TEXT NOT NULL,
    "profile" TEXT NOT NULL,
    "signal" TEXT NOT NULL,
    "strategyId" TEXT NOT NULL,
    "strategyVersion" INTEGER NOT NULL,
    "modelVersion" TEXT NOT NULL,
    "instrumentKey" TEXT NOT NULL,
    "tradingSymbol" TEXT NOT NULL,
    "expiry" TEXT NOT NULL,
    "predictedAt" TIMESTAMP(3) NOT NULL,
    "horizonEndsAt" TIMESTAMP(3) NOT NULL,
    "referencePrice" DECIMAL(16,4) NOT NULL,
    "basisOffset" DECIMAL(16,4) NOT NULL,
    "entryMin" DECIMAL(16,4) NOT NULL,
    "entryMax" DECIMAL(16,4) NOT NULL,
    "stopLoss" DECIMAL(16,4) NOT NULL,
    "target1" DECIMAL(16,4) NOT NULL,
    "target2" DECIMAL(16,4) NOT NULL,
    "target3" DECIMAL(16,4) NOT NULL,
    "buyScore" DOUBLE PRECISION NOT NULL,
    "sellScore" DOUBLE PRECISION NOT NULL,
    "lotSize" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FuturesPrediction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FuturesPredictionOutcome" (
    "id" TEXT NOT NULL,
    "predictionId" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    "firstHitAt" TIMESTAMP(3),
    "maxTargetReached" INTEGER NOT NULL DEFAULT 0,
    "exitPrice" DECIMAL(16,4),
    "realizedR" DOUBLE PRECISION,
    "mfeR" DOUBLE PRECISION,
    "maeR" DOUBLE PRECISION,
    "dataInterval" TEXT NOT NULL,
    "barsUsed" INTEGER NOT NULL,
    "evaluatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FuturesPredictionOutcome_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FuturesPaperAccount" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "startingCapital" DECIMAL(16,2) NOT NULL,
    "cash" DECIMAL(16,2) NOT NULL,
    "chargesPaid" DECIMAL(16,2) NOT NULL DEFAULT 0,
    "lastSettledDate" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FuturesPaperAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FuturesPaperOrder" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "clientOrderId" TEXT NOT NULL,
    "instrumentKey" TEXT NOT NULL,
    "underlying" TEXT NOT NULL,
    "tradingSymbol" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "intent" TEXT NOT NULL,
    "orderType" TEXT NOT NULL,
    "lots" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL,
    "limitPrice" DECIMAL(16,4),
    "stopLoss" DECIMAL(16,4),
    "target" DECIMAL(16,4),
    "status" TEXT NOT NULL,
    "filledQty" INTEGER NOT NULL DEFAULT 0,
    "avgFillPrice" DECIMAL(16,4),
    "charges" DECIMAL(16,2) NOT NULL DEFAULT 0,
    "rejectReason" TEXT,
    "positionId" TEXT,
    "predictionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FuturesPaperOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FuturesPaperPosition" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "instrumentKey" TEXT NOT NULL,
    "underlying" TEXT NOT NULL,
    "tradingSymbol" TEXT NOT NULL,
    "segment" TEXT NOT NULL,
    "expiry" TEXT NOT NULL,
    "lotSize" INTEGER NOT NULL,
    "direction" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "avgEntryPrice" DECIMAL(16,4) NOT NULL,
    "settlementRef" DECIMAL(16,4) NOT NULL,
    "stopLoss" DECIMAL(16,4) NOT NULL,
    "target" DECIMAL(16,4),
    "blockedMargin" DECIMAL(16,2) NOT NULL,
    "settledPnl" DECIMAL(16,2) NOT NULL DEFAULT 0,
    "charges" DECIMAL(16,2) NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL,
    "exitPrice" DECIMAL(16,4),
    "exitReason" TEXT,
    "realizedPnl" DECIMAL(16,2),
    "highestPrice" DECIMAL(16,4) NOT NULL,
    "lowestPrice" DECIMAL(16,4) NOT NULL,
    "predictionId" TEXT,
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FuturesPaperPosition_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FuturesPaperLedger" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "amount" DECIMAL(16,2) NOT NULL,
    "positionId" TEXT,
    "orderId" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FuturesPaperLedger_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FuturesPrediction_underlying_profile_predictedAt_idx" ON "FuturesPrediction"("underlying", "profile", "predictedAt");

-- CreateIndex
CREATE INDEX "FuturesPrediction_strategyId_predictedAt_idx" ON "FuturesPrediction"("strategyId", "predictedAt");

-- CreateIndex
CREATE INDEX "FuturesPrediction_horizonEndsAt_idx" ON "FuturesPrediction"("horizonEndsAt");

-- CreateIndex
CREATE UNIQUE INDEX "FuturesPredictionOutcome_predictionId_key" ON "FuturesPredictionOutcome"("predictionId");

-- CreateIndex
CREATE INDEX "FuturesPredictionOutcome_result_idx" ON "FuturesPredictionOutcome"("result");

-- CreateIndex
CREATE UNIQUE INDEX "FuturesPaperAccount_userId_key" ON "FuturesPaperAccount"("userId");

-- CreateIndex
CREATE INDEX "FuturesPaperOrder_accountId_createdAt_idx" ON "FuturesPaperOrder"("accountId", "createdAt");

-- CreateIndex
CREATE INDEX "FuturesPaperOrder_status_idx" ON "FuturesPaperOrder"("status");

-- CreateIndex
CREATE UNIQUE INDEX "FuturesPaperOrder_userId_clientOrderId_key" ON "FuturesPaperOrder"("userId", "clientOrderId");

-- CreateIndex
CREATE INDEX "FuturesPaperPosition_accountId_status_idx" ON "FuturesPaperPosition"("accountId", "status");

-- CreateIndex
CREATE INDEX "FuturesPaperPosition_status_idx" ON "FuturesPaperPosition"("status");

-- CreateIndex
CREATE INDEX "FuturesPaperLedger_accountId_createdAt_idx" ON "FuturesPaperLedger"("accountId", "createdAt");

-- AddForeignKey
ALTER TABLE "FuturesPredictionOutcome" ADD CONSTRAINT "FuturesPredictionOutcome_predictionId_fkey" FOREIGN KEY ("predictionId") REFERENCES "FuturesPrediction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FuturesPaperOrder" ADD CONSTRAINT "FuturesPaperOrder_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "FuturesPaperAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FuturesPaperPosition" ADD CONSTRAINT "FuturesPaperPosition_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "FuturesPaperAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FuturesPaperLedger" ADD CONSTRAINT "FuturesPaperLedger_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "FuturesPaperAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Issued predictions are immutable, outcomes are written once, and the paper ledger is append-only.
CREATE OR REPLACE FUNCTION futures_reject_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% rows are immutable (% rejected)', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "FuturesPrediction_immutable" BEFORE UPDATE OR DELETE ON "FuturesPrediction"
  FOR EACH ROW EXECUTE FUNCTION futures_reject_change();
CREATE TRIGGER "FuturesPredictionOutcome_immutable" BEFORE UPDATE OR DELETE ON "FuturesPredictionOutcome"
  FOR EACH ROW EXECUTE FUNCTION futures_reject_change();
CREATE TRIGGER "FuturesPaperLedger_append_only" BEFORE UPDATE OR DELETE ON "FuturesPaperLedger"
  FOR EACH ROW EXECUTE FUNCTION futures_reject_change();
