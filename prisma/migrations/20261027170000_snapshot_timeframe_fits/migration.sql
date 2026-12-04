-- Each paper prediction's fit with every trader timeframe's buy/sell signal when it appeared. Additive only - null = not recorded.

-- AlterTable
ALTER TABLE "OpportunitySnapshot" ADD COLUMN     "timeframeFits" JSONB;
