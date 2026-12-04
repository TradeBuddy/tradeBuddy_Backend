import type { TrendComponents } from "../services/marketState.service.js";
/**
 * Derived price-action context feeding the Confidence Engine's
 * trend-strength / support-resistance / multi-timeframe factors
 * (scoring.service.ts). Computed from stored candles - see
 * technicalContext.service.ts - and deliberately all-nullable: an
 * underlying with no synced candle history yet (or a DB hiccup) reports
 * "no data", never a guessed number.
 */
export interface TechnicalContextDto {
  /** % change from the oldest to newest close in the daily lookback window (~45 calendar days). Sign = direction. */
  mediumTermChangePercent: number | null;
  /** Same idea over the shorter (1-hour candle, ~5 calendar day) lookback - the other side of the multi-timeframe comparison. */
  shortTermChangePercent: number | null;
  /** Nearest pivot swing low below spot, from the daily lookback. */
  nearestSupport: number | null;
  /** Nearest pivot swing high above spot, from the daily lookback. */
  nearestResistance: number | null;
  /**
   * Nearest swing low below / high above spot on the 1-hour candles (~5 days). In a strong trend the daily pivots can
   * sit far away (a straight rally leaves no daily swing low behind it) - strike placement uses whichever is nearer.
   */
  intradaySupport?: number | null;
  intradayResistance?: number | null;
  /** min(distance to support, distance to resistance) as a % of spot; null when neither level was found. */
  distanceToNearestLevelPercent: number | null;
  /** Annualized close-to-close realized volatility over the last ~20 daily bars, decimal (0.15 = 15%). Compared against IV to judge whether premium is rich or cheap. */
  realizedVolatility?: number | null;
  /** 14-bar daily Average True Range as a % of spot. */
  atrPercent?: number | null;
  /** Multi-day trend structure - SMA/EMA/ADX/RSI/MACD/swings (rulebook §5). Null without enough history. */
  trend?: TrendComponents | null;
  /** Rolling 20-day realized vol history (oldest first) - volatility level for stocks, expansion evidence for all. */
  rvSeries?: number[];
  /** India VIX daily closes (decimal, oldest first) for index underlyings - the IV rank/percentile history. */
  vixHistory?: number[] | null;
  /** The underlying's own daily ATM IV history (decimal, oldest first) - IV rank for stocks. */
  ivHistory?: number[] | null;
  /** A split/bonus-sized price break in the stored history; everything before it was dropped (unadjusted prices aren't comparable). */
  corporateActionSuspected?: { barsDropped: number; ratio: number } | null;
  /** TradingView-default indicators (EMA, RSI, MACD, ADX/DMI, Supertrend, Bollinger) read as one -1..1 score - indicatorRead.ts. */
  indicatorRead?: import("../services/indicatorRead.js").IndicatorReadDto | null;
}
