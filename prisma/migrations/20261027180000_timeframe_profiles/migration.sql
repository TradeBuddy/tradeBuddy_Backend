-- Admin overrides of the per trader type multi-timeframe profiles (primary / confirmation / entry). Additive only - null = code defaults.

-- AlterTable
ALTER TABLE "StrategyConfig" ADD COLUMN     "timeframeProfiles" JSONB;
