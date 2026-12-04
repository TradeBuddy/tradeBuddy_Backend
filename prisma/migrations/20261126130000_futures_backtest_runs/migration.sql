-- CreateTable
CREATE TABLE "FuturesBacktestRun" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "params" JSONB NOT NULL,
    "results" JSONB,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "FuturesBacktestRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FuturesBacktestRun_createdAt_idx" ON "FuturesBacktestRun"("createdAt");

-- CreateIndex
CREATE INDEX "FuturesBacktestRun_status_idx" ON "FuturesBacktestRun"("status");

