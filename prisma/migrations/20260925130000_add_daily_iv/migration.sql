-- CreateTable
CREATE TABLE "DailyIv" (
    "underlyingSymbol" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "atmIv" DOUBLE PRECISION NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DailyIv_pkey" PRIMARY KEY ("underlyingSymbol","date")
);
