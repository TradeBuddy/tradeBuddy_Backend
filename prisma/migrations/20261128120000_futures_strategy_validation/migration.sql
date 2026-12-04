-- CreateTable
CREATE TABLE "FuturesStrategyValidation" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "profile" TEXT NOT NULL,
    "strategyId" TEXT NOT NULL,
    "strategyVersion" INTEGER NOT NULL,
    "side" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "evidenceStatus" TEXT NOT NULL,
    "validationVersion" TEXT NOT NULL,
    "evaluationVersion" TEXT NOT NULL,
    "reliabilityVersion" TEXT NOT NULL,
    "reliability" DOUBLE PRECISION,
    "reliabilityMax" DOUBLE PRECISION,
    "reliabilityComplete" BOOLEAN NOT NULL DEFAULT false,
    "components" JSONB NOT NULL,
    "metrics" JSONB NOT NULL,
    "checks" JSONB NOT NULL,
    "cohorts" JSONB NOT NULL,
    "levels" JSONB NOT NULL,
    "failure" JSONB NOT NULL,
    "excursion" JSONB NOT NULL,
    "exits" JSONB NOT NULL,
    "audit" JSONB NOT NULL,
    "period" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FuturesStrategyValidation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FuturesStrategyPromotion" (
    "id" TEXT NOT NULL,
    "strategyId" TEXT NOT NULL,
    "strategyVersion" INTEGER NOT NULL,
    "profile" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "fromState" TEXT,
    "toState" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "evidence" JSONB,
    "actor" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FuturesStrategyPromotion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FuturesStrategyAlert" (
    "id" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "strategyId" TEXT NOT NULL,
    "strategyVersion" INTEGER NOT NULL,
    "profile" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "metrics" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "FuturesStrategyAlert_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FuturesStrategyExperiment" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "profile" TEXT NOT NULL,
    "scenarioId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "config" JSONB NOT NULL,
    "datasetVersion" TEXT NOT NULL,
    "periods" JSONB NOT NULL,
    "baseline" JSONB NOT NULL,
    "candidate" JSONB NOT NULL,
    "conclusion" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FuturesStrategyExperiment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FuturesStrategyValidation_profile_strategyId_side_createdAt_idx" ON "FuturesStrategyValidation"("profile", "strategyId", "side", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "FuturesStrategyValidation_runId_profile_strategyId_side_key" ON "FuturesStrategyValidation"("runId", "profile", "strategyId", "side");

-- CreateIndex
CREATE INDEX "FuturesStrategyPromotion_strategyId_strategyVersion_profile_idx" ON "FuturesStrategyPromotion"("strategyId", "strategyVersion", "profile", "side", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "FuturesStrategyAlert_dedupeKey_key" ON "FuturesStrategyAlert"("dedupeKey");

-- CreateIndex
CREATE INDEX "FuturesStrategyAlert_createdAt_idx" ON "FuturesStrategyAlert"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "FuturesStrategyExperiment_runId_profile_scenarioId_key" ON "FuturesStrategyExperiment"("runId", "profile", "scenarioId");

-- AddForeignKey
ALTER TABLE "FuturesStrategyValidation" ADD CONSTRAINT "FuturesStrategyValidation_runId_fkey" FOREIGN KEY ("runId") REFERENCES "FuturesReplayRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FuturesStrategyExperiment" ADD CONSTRAINT "FuturesStrategyExperiment_runId_fkey" FOREIGN KEY ("runId") REFERENCES "FuturesReplayRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

