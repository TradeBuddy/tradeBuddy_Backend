-- Per-user Opportunity Radar stock selection, and the expected edge recorded with each prediction snapshot.
-- Additive only.

-- CreateTable
CREATE TABLE "RadarStockSelection" (
    "userId" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'ALL',
    "instrumentKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RadarStockSelection_pkey" PRIMARY KEY ("userId")
);

-- AddForeignKey
ALTER TABLE "RadarStockSelection" ADD CONSTRAINT "RadarStockSelection_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "OpportunitySnapshot" ADD COLUMN     "expectedNetEdge" DOUBLE PRECISION;
