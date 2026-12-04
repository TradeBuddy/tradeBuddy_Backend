-- CreateTable
CREATE TABLE "StrategyVerdict" (
    "strategy" TEXT NOT NULL,
    "verdict" TEXT NOT NULL,
    "trades" INTEGER NOT NULL,
    "winRate" DOUBLE PRECISION,
    "expectancyPercent" DOUBLE PRECISION,
    "tStat" DOUBLE PRECISION,
    "symbolsPositive" INTEGER NOT NULL,
    "symbolsTested" INTEGER NOT NULL,
    "horizonDays" INTEGER NOT NULL,
    "reasons" TEXT[],
    "testedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StrategyVerdict_pkey" PRIMARY KEY ("strategy")
);
