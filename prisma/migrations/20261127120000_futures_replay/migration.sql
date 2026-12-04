-- Futures signal replay (additive): one row per replay run, and every unique BUY/SELL recommendation the production
-- engine produced during the replay, kept permanently with its final status (executed / not executed / why).
CREATE TABLE "FuturesReplayRun" (
    "id" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "params" JSONB NOT NULL,
    "summary" JSONB,
    "reportDir" TEXT,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    CONSTRAINT "FuturesReplayRun_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "FuturesReplayRun_createdAt_idx" ON "FuturesReplayRun"("createdAt");

CREATE TABLE "FuturesReplaySignal" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "recommendationId" TEXT NOT NULL,
    "profile" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "strategyId" TEXT NOT NULL,
    "signal" TEXT NOT NULL,
    "scanAt" TIMESTAMP(3) NOT NULL,
    "confidence" DOUBLE PRECISION NOT NULL,
    "finalStatus" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FuturesReplaySignal_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "FuturesReplaySignal_runId_recommendationId_key" ON "FuturesReplaySignal"("runId", "recommendationId");
CREATE INDEX "FuturesReplaySignal_runId_profile_idx" ON "FuturesReplaySignal"("runId", "profile");
ALTER TABLE "FuturesReplaySignal" ADD CONSTRAINT "FuturesReplaySignal_runId_fkey" FOREIGN KEY ("runId") REFERENCES "FuturesReplayRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
