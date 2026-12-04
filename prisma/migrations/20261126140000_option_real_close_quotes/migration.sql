-- Additive: closing option quotes rebuilt for the real-price options backtest (src/modules/optionsRealBacktest).
-- The live feed's option ticks carry no underlying price, so the existing OptionDailyQuote build keeps no rows from
-- them; this table takes the underlying's price from its own recorded snapshot instead. OptionDailyQuote is untouched.
CREATE TABLE "OptionRealCloseQuote" (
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
    "underlyingSource" TEXT NOT NULL,
    "capturedAt" TIMESTAMP(3) NOT NULL,
    "builtAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OptionRealCloseQuote_pkey" PRIMARY KEY ("date","underlyingSymbol","expiry","strike","optionType")
);
CREATE INDEX "OptionRealCloseQuote_underlyingSymbol_date_idx" ON "OptionRealCloseQuote"("underlyingSymbol", "date");
CREATE INDEX "OptionRealCloseQuote_date_idx" ON "OptionRealCloseQuote"("date");
