-- Smart position monitoring: lock kinds (strategy / leg / stock), recommendations, alert resolution time. Additive only.

-- AlterTable
ALTER TABLE "TrackedTrade" ADD COLUMN     "lockKind" TEXT NOT NULL DEFAULT 'STRATEGY',
ADD COLUMN     "recommendation" TEXT NOT NULL DEFAULT 'HOLD',
ADD COLUMN     "sourceStrategy" TEXT;

-- AlterTable
ALTER TABLE "TradeAlert" ADD COLUMN     "recommendation" TEXT,
ADD COLUMN     "resolvedAt" TIMESTAMP(3);

