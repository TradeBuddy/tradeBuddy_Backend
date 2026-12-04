-- Daily futures OI history (additive): one row per contract per IST trading day, refreshed while the market-data
-- worker runs (the last write of the day is the closing value). Lets OI-based strategies be replayed later.
CREATE TABLE "FuturesOISnapshot" (
    "date" TEXT NOT NULL,
    "instrumentKey" TEXT NOT NULL,
    "underlying" TEXT NOT NULL,
    "segment" TEXT NOT NULL,
    "contractMonth" TEXT NOT NULL,
    "expiry" TEXT NOT NULL,
    "lotSize" INTEGER NOT NULL,
    "ltp" DOUBLE PRECISION NOT NULL,
    "volume" BIGINT,
    "oi" BIGINT,
    "oiChange" BIGINT,
    "spot" DOUBLE PRECISION,
    "basis" DOUBLE PRECISION,
    "basisPct" DOUBLE PRECISION,
    "capturedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "FuturesOISnapshot_pkey" PRIMARY KEY ("date", "instrumentKey")
);
CREATE INDEX "FuturesOISnapshot_underlying_date_idx" ON "FuturesOISnapshot"("underlying", "date");
