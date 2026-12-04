-- Trader type (holding horizon + style) on the user profile. Additive only - null = not chosen yet.

-- CreateEnum
CREATE TYPE "TraderType" AS ENUM ('LONG_TERM_INVESTOR', 'SHORT_TERM_INVESTOR', 'SWING_TRADER', 'INTRADAY_TRADER', 'SCALPER', 'OPTIONS_TRADER', 'CONSERVATIVE_INVESTOR', 'POSITIONAL_TRADER');

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "traderType" "TraderType";
