import type { OiAnalysisDto } from "./oiState.model.js";
import type { IntradayState } from "../services/intradayBars.service.js";

// PRD §7: Granular 7-level Market Direction / Sentiment
export type MarketDirection =
  | "STRONG_BULLISH"
  | "BULLISH"
  | "MILD_BULLISH"
  | "NEUTRAL"
  | "MILD_BEARISH"
  | "BEARISH"
  | "STRONG_BEARISH";

export type MarketSentiment = MarketDirection;

// PRD §7: Market Regime Conditions
export type MarketCondition =
  | "TRENDING"
  | "RANGE_BOUND"
  | "BREAKOUT"
  | "HIGH_VOLATILITY"
  | "LOW_VOLATILITY"
  | "VOLATILITY_EXPANSION"
  | "VOLATILITY_COMPRESSION"
  | "EVENT_DRIVEN"
  | "UNCERTAIN";

// PRD §13: India VIX Detailed Metrics & Commentary
export interface IndiaVixDetailsDto {
  current: number;
  dayOpen: number | null;
  dayHigh: number | null;
  dayLow: number | null;
  change: number | null;
  changePercent: number | null;
  trend: "RISING" | "FALLING" | "STABLE";
  regime: "HIGH_VOLATILITY" | "MODERATE_VOLATILITY" | "LOW_VOLATILITY" | "VOLATILITY_EXPANSION" | "VOLATILITY_COMPRESSION";
  isSpike: boolean;
  commentary: string;
}

// PRD §6 step 7: "Detect unusual activity" - a strike whose OI moved by an
// outsized fraction of its own current OI today, a simple same-day surge
// heuristic (not a rolling-average model, which would need historical
// intraday OI snapshots this system doesn't keep at that granularity).
export interface UnusualActivityDto {
  strike: number;
  optionType: "CE" | "PE";
  oi: number;
  changeInOi: number;
  /** |changeInOi| / max(oi, 1) - how large today's OI move is relative to the strike's current OI. */
  changeInOiRatio: number;
}

export interface MarketRegimeIndicators {
  ltp: number;
  dayOpen: number | null;
  dayHigh: number | null;
  dayLow: number | null;
  /** (ltp - dayOpen) / dayOpen, as a percentage. */
  priceChangePercent: number | null;
  /** (dayHigh - dayLow) / dayOpen, as a percentage - a rough measure of the day's realized range. */
  dayRangePercent: number | null;
  /** Total put OI / total call OI across the nearest expiry's option chain. */
  putCallRatio: number | null;
  /** Mean IV across strikes within ~5% of spot, nearest expiry. */
  averageIv: number | null;
  /** India VIX level, the market-wide volatility gauge. */
  indiaVix: number | null;
  vixDetails: IndiaVixDetailsDto | null;
  totalOptionVolume: number | null;
  totalOptionOi: number | null;
  nearestExpiry: string | null;
  /** Previous session's close. */
  prevClose?: number | null;
  /** (dayOpen - prevClose) / prevClose, as a percentage - the overnight gap. */
  gapPercent?: number | null;
  /**
   * Today's OI *flow* near the money: (put OI added - call OI added) / total
   * |OI change|, in [-1, 1]. Positive = puts being written (supportive).
   * Deliberately a different signal from putCallRatio (a static level), so
   * the two aren't double-counted.
   */
  oiFlowRatio?: number | null;
  /** Session VWAP and spot's % distance from it (positive = above). */
  vwap?: number | null;
  vwapDeviationPercent?: number | null;
  /** Today's cumulative volume / the median by this time of day in previous sessions. Null for indices or without intraday history. */
  relativeVolume?: number | null;
  /** Today's range so far / the median range by this time of day in previous sessions. */
  relativeRange?: number | null;
  /** (total buy qty - total sell qty) / (sum), in [-1, 1]. */
  bookImbalance?: number | null;
  /** NIFTY's own intraday change, % - the market context for a stock. Null for NIFTY itself. */
  marketChangePercent?: number | null;
  /** Option legs in the OI band whose OI reading was too old to use (excluded from PCR / OI flow). */
  staleOiLegs?: number;
  /** Rolling intraday state from live 1-minute bars (recent window, not whole-session). */
  intraday?: IntradayState | null;
}

export type TradingStatus = "TRADING" | "HALTED" | "UPPER_CIRCUIT" | "LOWER_CIRCUIT" | "UNKNOWN";

/** How trustworthy the inputs behind this regime (and anything built on it) are right now. */
export interface DataQualityDto {
  /** 0-1. Multiplies the opportunity score; below the configured floor nothing is tradable. */
  score: number;
  /** STALE = must not produce live opportunities at all. */
  status: "GOOD" | "DEGRADED" | "POOR" | "STALE";
  feedConnected: boolean;
  /** Feed timestamp of the underlying's latest tick. */
  dataTimestamp: string | null;
  underlyingAgeMs: number | null;
  vixAgeMs: number | null;
  /** Fraction of near-ATM option legs with a fresh quote. */
  freshOptionLegRatio: number | null;
  /** HALTED / *_CIRCUIT = the underlying can't be traded normally - no new opportunities. */
  tradingStatus?: TradingStatus;
  issues: string[];
}

export interface MarketRegimeDto {
  underlyingSymbol: string;
  sentiment: MarketSentiment;
  condition: MarketCondition;
  indicators: MarketRegimeIndicators;
  dataQuality?: DataQualityDto;
  /** OI state engine output for the nearest expiry's dynamic ATM window - states, velocity, migration, concentration. */
  oiAnalysis?: OiAnalysisDto | null;
  vixDetails: IndiaVixDetailsDto | null;
  /** PRD §6 step 7 - top strikes by same-day OI-surge ratio, nearest expiry only. Empty when nothing crossed the threshold. */
  unusualActivity: UnusualActivityDto[];
  computedAt: string;
}

