-- Additive: real option-price backtest evidence (see schema.prisma OptionRealEvidence). Rollback: DROP TABLE "OptionRealEvidence";
CREATE TABLE "OptionRealEvidence" (
    "scope" TEXT NOT NULL,
    "horizonDays" INTEGER NOT NULL,
    "strategy" TEXT NOT NULL,
    "configId" TEXT NOT NULL,
    "engineVersion" TEXT NOT NULL,
    "classification" TEXT NOT NULL,
    "trades" INTEGER NOT NULL,
    "netPnl" DOUBLE PRECISION NOT NULL,
    "profitFactor" DOUBLE PRECISION,
    "avgR" DOUBLE PRECISION,
    "profitableWindows" DOUBLE PRECISION,
    "holmP" DOUBLE PRECISION,
    "evidenceFrom" TIMESTAMP(3) NOT NULL,
    "evidenceTo" TIMESTAMP(3) NOT NULL,
    "computedAt" TIMESTAMP(3) NOT NULL,
    "reasons" TEXT[],

    CONSTRAINT "OptionRealEvidence_pkey" PRIMARY KEY ("scope","horizonDays","strategy")
);
