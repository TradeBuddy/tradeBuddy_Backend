-- CreateTable
CREATE TABLE "OptionDailyQuote" (
    "date" TEXT NOT NULL,
    "underlyingSymbol" TEXT NOT NULL,
    "expiry" TEXT NOT NULL,
    "strike" DOUBLE PRECISION NOT NULL,
    "optionType" TEXT NOT NULL,
    "bid" DOUBLE PRECISION NOT NULL,
    "ask" DOUBLE PRECISION NOT NULL,
    "ltp" DOUBLE PRECISION,
    "iv" DOUBLE PRECISION,
    "oi" DOUBLE PRECISION,
    "volume" DOUBLE PRECISION,
    "underlyingPrice" DOUBLE PRECISION NOT NULL,
    "capturedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OptionDailyQuote_pkey" PRIMARY KEY ("date","underlyingSymbol","expiry","strike","optionType")
);

-- CreateIndex
CREATE INDEX "OptionDailyQuote_underlyingSymbol_date_idx" ON "OptionDailyQuote"("underlyingSymbol", "date");
