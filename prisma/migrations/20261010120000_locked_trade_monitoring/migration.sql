-- Locked trades: immutable snapshot, idea vs entered vs exited, per-user alerts, history, watchlist.
-- Additive only - no existing column or row is dropped.

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "tradeAlertPrefs" JSONB;

-- AlterTable
ALTER TABLE "TrackedTrade" ADD COLUMN     "activeLockKey" TEXT,
ADD COLUMN     "alertRules" JSONB,
ADD COLUMN     "alertState" JSONB,
ADD COLUMN     "archivedAt" TIMESTAMP(3),
ADD COLUMN     "chargesEstimate" DOUBLE PRECISION,
ADD COLUMN     "dataStale" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "enteredAt" TIMESTAMP(3),
ADD COLUMN     "entryFills" JSONB,
ADD COLUMN     "exitedLots" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "exits" JSONB,
ADD COLUMN     "expiryOutcome" JSONB,
ADD COLUMN     "lastQuoteAt" TIMESTAMP(3),
ADD COLUMN     "missedProfitEstimate" DOUBLE PRECISION,
ADD COLUMN     "monitorStatus" TEXT NOT NULL DEFAULT 'MONITORING',
ADD COLUMN     "opportunityKey" TEXT,
ADD COLUMN     "outcome" TEXT,
ADD COLUMN     "pausedAt" TIMESTAMP(3),
ADD COLUMN     "peakAt" TIMESTAMP(3),
ADD COLUMN     "realizedPnl" DOUBLE PRECISION,
ADD COLUMN     "snapshot" JSONB,
ADD COLUMN     "targetReachedAt" TIMESTAMP(3),
ADD COLUMN     "tradeState" TEXT NOT NULL DEFAULT 'ENTERED',
ADD COLUMN     "troughAt" TIMESTAMP(3),
ADD COLUMN     "troughPnl" DOUBLE PRECISION,
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "verification" TEXT NOT NULL DEFAULT 'UNVERIFIED',
ADD COLUMN     "verificationNote" TEXT,
ADD COLUMN     "verifiedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "TradeAlert" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "trackedTradeId" TEXT NOT NULL,
    "rule" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "underlyingSymbol" TEXT NOT NULL,
    "strategy" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "previousState" TEXT,
    "newState" TEXT,
    "reasons" JSONB NOT NULL,
    "values" JSONB NOT NULL,
    "strategyValue" DOUBLE PRECISION,
    "pnl" DOUBLE PRECISION,
    "pnlKind" TEXT,
    "dataTimestamp" TIMESTAMP(3),
    "suggestedAction" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deliveredAt" TIMESTAMP(3),
    "readAt" TIMESTAMP(3),
    "acknowledgedAt" TIMESTAMP(3),
    "dismissedAt" TIMESTAMP(3),
    "snoozedUntil" TIMESTAMP(3),

    CONSTRAINT "TradeAlert_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TradeEvent" (
    "id" TEXT NOT NULL,
    "trackedTradeId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "fromStatus" TEXT,
    "toStatus" TEXT,
    "pnl" DOUBLE PRECISION,
    "strategyValue" DOUBLE PRECISION,
    "spot" DOUBLE PRECISION,
    "data" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TradeEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WatchlistItem" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "underlyingSymbol" TEXT NOT NULL,
    "strategy" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WatchlistItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TradeAlert_userId_createdAt_idx" ON "TradeAlert"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "TradeAlert_userId_readAt_idx" ON "TradeAlert"("userId", "readAt");

-- CreateIndex
CREATE INDEX "TradeAlert_trackedTradeId_createdAt_idx" ON "TradeAlert"("trackedTradeId", "createdAt");

-- CreateIndex
CREATE INDEX "TradeEvent_trackedTradeId_createdAt_idx" ON "TradeEvent"("trackedTradeId", "createdAt");

-- CreateIndex
CREATE INDEX "TradeEvent_userId_createdAt_idx" ON "TradeEvent"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "WatchlistItem_userId_idx" ON "WatchlistItem"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "WatchlistItem_userId_underlyingSymbol_strategy_key" ON "WatchlistItem"("userId", "underlyingSymbol", "strategy");

-- CreateIndex
CREATE UNIQUE INDEX "TrackedTrade_activeLockKey_key" ON "TrackedTrade"("activeLockKey");

-- CreateIndex
CREATE INDEX "TrackedTrade_userId_monitorStatus_idx" ON "TrackedTrade"("userId", "monitorStatus");

-- CreateIndex
CREATE INDEX "TrackedTrade_userId_archivedAt_idx" ON "TrackedTrade"("userId", "archivedAt");

-- CreateIndex
CREATE INDEX "TrackedTrade_expiry_idx" ON "TrackedTrade"("expiry");

-- AddForeignKey
ALTER TABLE "TradeAlert" ADD CONSTRAINT "TradeAlert_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TradeAlert" ADD CONSTRAINT "TradeAlert_trackedTradeId_fkey" FOREIGN KEY ("trackedTradeId") REFERENCES "TrackedTrade"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TradeEvent" ADD CONSTRAINT "TradeEvent_trackedTradeId_fkey" FOREIGN KEY ("trackedTradeId") REFERENCES "TrackedTrade"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WatchlistItem" ADD CONSTRAINT "WatchlistItem_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Backfill: every existing row came from "I took this trade", so it is an
-- entered trade, entered when it was opened. Map the old evaluation status
-- onto the new user-facing status.
UPDATE "TrackedTrade" SET "enteredAt" = "openedAt" WHERE "tradeState" = 'ENTERED' AND "enteredAt" IS NULL;
UPDATE "TrackedTrade" SET "tradeState" = 'EXITED', "monitorStatus" = 'CLOSED' WHERE "status" = 'CLOSED';
UPDATE "TrackedTrade" SET "monitorStatus" = 'EXPIRED' WHERE "status" = 'EXPIRED';
