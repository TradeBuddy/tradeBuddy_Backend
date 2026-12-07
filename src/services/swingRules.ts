import type { OhlcPoint, TrendComponents } from "./marketState.service.js";

/**
 * Swing (multi-day, delivery) long rules adopted from the Market Lab research (github.com/heysanjeevv/market-lab,
 * MIT): 23 long strategies backtested on 5 years of daily data for ~465 NSE stocks, net of full delivery costs, with
 * a train / out-of-sample split (out-of-sample = trades from July 2024). Across all 78,661 of those trades:
 *
 * - Relative strength against Nifty over 63 sessions ranked results in BOTH periods - net per trade (full / OOS):
 *   weaker than Nifty +1.1% / -1.4%, RS 0-15 +1.7% / -0.8%, RS 15-30 +2.0% / -0.5%, RS 30+ +3.3% / +1.1%.
 *   Only the strongest stocks stayed profitable out of sample; a stock weaker than Nifty was the worst bucket.
 * - Market filter (Nifty above its 200-day average): +2.3% vs +0.15% net per trade over the full period (its best
 *   setup: +4.2% vs +1.1%); out of sample the gap was small (-0.6% vs -0.7%) - a risk filter, not an edge.
 * - Every strategy traded only inside the trend template below; delivery round trips cost ~0.3% of the trade.
 *
 * Re-cut on liquid large caps (turnover > ₹100 cr/day - TradeBuddy's universe), net per trade (full / OOS):
 * - Nifty below its 200-day AND the stock weaker than Nifty: -2.7% / -3.0% - the worst cell in both periods.
 * - Round-trip costs above 20% of the risk to the stop: negative in both periods (a stop too tight for delivery).
 * - "Earnings-style gap & go" was the only one of the 23 setups positive out of sample: +0.6% / +0.8% (341 trades).
 * - Market Lab's model book held at most 10 positions of 10% of capital each.
 *
 * These are pure functions over daily trend components; a null input means "unknown" and never blocks on its own.
 */

/** Relative strength (63-day return minus Nifty's) below this is "weaker than Nifty" - the worst bucket. */
export const RS_WEAK_BELOW = 0;
/** At or above this a stock is a relative-strength leader (the only bucket positive out of sample). */
export const RS_LEADER_FROM = 30;
/** Round-trip delivery charges above this fraction of the loss to the stop: the stop is too tight to pay for the trade. */
export const MAX_CHARGES_TO_RISK = 0.2;
/** Default cap on one stock's share of account capital (Market Lab's book: 10 positions x 10%). */
export const DEFAULT_MAX_POSITION_PERCENT = 10;

/** Gap & go thresholds - Market Lab's definition. */
const GAP_GO_MIN_GAP_PERCENT = 3;
const GAP_GO_MIN_VOLUME_MULTIPLE = 2.5;
const GAP_GO_VOLUME_LOOKBACK = 50;

export interface TrendTemplate {
  /** All three conditions hold; null when the history is too short to tell (under ~200 sessions). */
  ok: boolean | null;
  /** Close below its 200-day average - the long-term trend is down. */
  belowLongTerm: boolean;
  /** Plain-language list of the conditions that failed. */
  failed: string[];
}

/**
 * Stage-2 uptrend: close > SMA200, SMA50 > SMA200 and EMA20 > SMA50 - prices stacked in rising order, the structure
 * every Market Lab long strategy required before it would buy.
 */
export function trendTemplate(trend: TrendComponents | null | undefined): TrendTemplate {
  const close = trend?.close ?? null;
  const sma50 = trend?.sma50 ?? null;
  const sma200 = trend?.sma200 ?? null;
  const ema20 = trend?.ema20 ?? null;
  if (close === null || sma50 === null || sma200 === null || ema20 === null) return { ok: null, belowLongTerm: false, failed: [] };
  const failed: string[] = [];
  if (!(close > sma200)) failed.push(`close ₹${close} is below its 200-day average ₹${sma200}`);
  if (!(sma50 > sma200)) failed.push("50-day average is below the 200-day");
  if (!(ema20 > sma50)) failed.push("20-day EMA is below the 50-day average");
  return { ok: failed.length === 0, belowLongTerm: !(close > sma200), failed };
}

/** Market filter: the benchmark's latest close against its 200-day average. Null when either is unknown. */
export function marketAbove200(benchmark: TrendComponents | null | undefined): boolean | null {
  const close = benchmark?.close ?? null;
  const sma200 = benchmark?.sma200 ?? null;
  return close === null || sma200 === null ? null : close > sma200;
}

/** The stock's 63-session return minus the benchmark's, in percentage points. Null when either is unknown. */
export function relativeStrength(stock: TrendComponents | null | undefined, benchmark: TrendComponents | null | undefined): number | null {
  const own = stock?.roc63 ?? null;
  const market = benchmark?.roc63 ?? null;
  return own === null || market === null ? null : Math.round((own - market) * 10) / 10;
}

export interface GapAndGo {
  /** Open vs the previous close, %. */
  gapPercent: number;
  /** Session volume / the prior 50 sessions' average. */
  volumeMultiple: number;
  /** The gap day's low - Market Lab's stop sat 0.3 ATR under it. */
  dayLow: number;
}

/**
 * The latest session gapped up 3%+ on 2.5x+ its 50-day average volume, closed above its open (held the gap) and above
 * its 50-day average - the news-driven continuation move (results, orders) that was Market Lab's only setup still
 * profitable out of sample. Its exit was a close under the 20-day EMA. Null when it isn't one, or open/volume is missing.
 */
export function detectGapAndGo(points: OhlcPoint[], sma50: number | null): GapAndGo | null {
  if (points.length < GAP_GO_VOLUME_LOOKBACK + 2 || sma50 === null) return null;
  const today = points[points.length - 1];
  const prevClose = points[points.length - 2].close;
  const open = today.open ?? null;
  const volume = today.volume ?? null;
  if (open === null || !(open > 0) || !(prevClose > 0) || volume === null || !(volume > 0)) return null;
  const prior = points.slice(-GAP_GO_VOLUME_LOOKBACK - 1, -1).map((p) => p.volume ?? 0);
  if (prior.some((v) => !(v > 0))) return null;
  const avgVolume = prior.reduce((sum, v) => sum + v, 0) / prior.length;
  const gapPercent = (open / prevClose - 1) * 100;
  const volumeMultiple = volume / avgVolume;
  if (gapPercent <= GAP_GO_MIN_GAP_PERCENT || volumeMultiple <= GAP_GO_MIN_VOLUME_MULTIPLE || !(today.close > open) || !(today.close > sma50)) return null;
  return { gapPercent: Math.round(gapPercent * 10) / 10, volumeMultiple: Math.round(volumeMultiple * 10) / 10, dayLow: today.low };
}
