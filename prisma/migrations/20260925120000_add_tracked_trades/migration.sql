-- CreateTable
CREATE TABLE "TrackedTrade" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "underlyingSymbol" TEXT NOT NULL,
    "strategy" TEXT NOT NULL,
    "expiry" TEXT NOT NULL,
    "lots" INTEGER NOT NULL DEFAULT 1,
    "lotSize" INTEGER NOT NULL,
    "legs" JSONB NOT NULL,
    "entryNetPerUnit" DOUBLE PRECISION NOT NULL,
    "maxLoss" DOUBLE PRECISION,
    "maxProfit" DOUBLE PRECISION,
    "exitPlan" JSONB NOT NULL,
    "invalidationLevels" JSONB,
    "entryMarketState" TEXT NOT NULL,
    "lean" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "peakPnl" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "lastPnl" DOUBLE PRECISION,
    "lastEvaluation" JSONB,
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),
    "closeReason" TEXT,

    CONSTRAINT "TrackedTrade_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TrackedTrade_userId_status_idx" ON "TrackedTrade"("userId", "status");

-- CreateIndex
CREATE INDEX "TrackedTrade_status_idx" ON "TrackedTrade"("status");

-- AddForeignKey
ALTER TABLE "TrackedTrade" ADD CONSTRAINT "TrackedTrade_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
