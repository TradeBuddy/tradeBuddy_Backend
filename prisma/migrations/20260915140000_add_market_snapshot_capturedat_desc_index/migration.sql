-- CreateIndex
-- Supports "latest snapshot per instrument" lookups (DISTINCT ON instrumentId
-- ORDER BY capturedAt DESC). The existing ascending (instrumentId, capturedAt)
-- index doesn't serve that access pattern efficiently on a table that grows
-- unbounded, which made those queries degrade into multi-second/minute scans.
CREATE INDEX "MarketSnapshot_instrumentId_capturedAt_desc_idx" ON "public"."MarketSnapshot"("instrumentId" ASC, "capturedAt" DESC);
