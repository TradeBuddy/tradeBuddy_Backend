-- Watchlist baseline: what the radar said when a stock was added, so its changes can be shown. Additive only.

-- AlterTable
ALTER TABLE "WatchlistItem" ADD COLUMN     "snapshot" JSONB;

