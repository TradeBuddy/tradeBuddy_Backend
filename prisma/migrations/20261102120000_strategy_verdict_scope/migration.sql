-- StrategyVerdict per market scope and holding period: key (scope, horizonDays, strategy) instead of strategy alone.
-- The verdicts are derived data the nightly backtest rewrites in full, so any rows from the single-key version are
-- dropped rather than guessed into a scope; the next run (or Admin -> Signals -> Run backtest) refills the table.

-- DeleteRows
DELETE FROM "StrategyVerdict";

-- AlterTable (guarded: a database built from the interim version of 20261030150000 already has the new shape)
ALTER TABLE "StrategyVerdict" ADD COLUMN IF NOT EXISTS "scope" TEXT NOT NULL;
ALTER TABLE "StrategyVerdict" DROP CONSTRAINT IF EXISTS "StrategyVerdict_pkey";
ALTER TABLE "StrategyVerdict" ADD CONSTRAINT "StrategyVerdict_pkey" PRIMARY KEY ("scope", "horizonDays", "strategy");
