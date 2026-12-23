import type { Bar } from "../types/futures.types.js";
import { isNum } from "./core.js";
import { ema, slope } from "../indicators/series.js";
import { dmi } from "../indicators/trend.js";
import { atrPercent, bollinger, percentileRank } from "../indicators/volatility.js";
import { structureTrend, swings, type StructureTrend } from "./structure.js";

/**
 * Trend reads and market regime (spec §15), from CLOSED bars. Directional and volatility regimes are separate.
 * Stateless in this version: no hysteresis between evaluations yet (listed as a limitation).
 */

export interface TrendRead {
  /** +1 bullish, -1 bearish, 0 neither, from the components below. */
  direction: 1 | -1 | 0;
  available: boolean;
  close: number | null;
  ema21: number | null;
  ema50: number | null;
  ema21Slope: number | null;
  adx: number | null;
  plusDi: number | null;
  minusDi: number | null;
  structure: StructureTrend;
}

const last = <T>(xs: T[]): T | undefined => xs[xs.length - 1];

/** One timeframe's trend. Needs at least 60 closed bars (EMA50 warm-up + slope); otherwise available = false. */
export function trendRead(bars: Bar[]): TrendRead {
  const closes = bars.map((b) => b.close);
  const e21 = ema(closes, 21);
  const e50 = ema(closes, 50);
  const d = dmi(bars, 14);
  const s21 = slope(e21, 5);
  const read: TrendRead = {
    direction: 0,
    available: bars.length >= 60,
    close: last(closes) ?? null,
    ema21: last(e21) ?? null,
    ema50: last(e50) ?? null,
    ema21Slope: last(s21) ?? null,
    adx: last(d.adx) ?? null,
    plusDi: last(d.plusDi) ?? null,
    minusDi: last(d.minusDi) ?? null,
    structure: structureTrend(swings(bars.slice(-100))),
  };
  if (!read.available || !isNum(read.ema21) || !isNum(read.ema50) || !isNum(read.close)) return { ...read, available: false };
  const up = read.ema21 > read.ema50 && read.close > read.ema21 && (read.ema21Slope ?? 0) > 0;
  const down = read.ema21 < read.ema50 && read.close < read.ema21 && (read.ema21Slope ?? 0) < 0;
  read.direction = up && read.structure !== "DOWN" ? 1 : down && read.structure !== "UP" ? -1 : 0;
  return read;
}

export type DirectionalRegime = "STRONG_BULLISH" | "WEAK_BULLISH" | "STRONG_BEARISH" | "WEAK_BEARISH" | "RANGE_BOUND" | "UNCERTAIN";
export type VolatilityRegime = "HIGH_VOLATILITY" | "LOW_VOLATILITY" | "VOLATILITY_EXPANSION" | "VOLATILITY_COMPRESSION" | "NORMAL" | "UNKNOWN";

/**
 * Directional regime: trend direction with ADX >= 25 strong, 20-25 weak; ADX < 20 with no direction = range.
 * Anything else (conflict, missing data) = UNCERTAIN.
 */
export function directionalRegime(t: TrendRead): DirectionalRegime {
  if (!t.available || !isNum(t.adx)) return "UNCERTAIN";
  if (t.direction === 1) return t.adx >= 25 ? "STRONG_BULLISH" : t.adx >= 20 ? "WEAK_BULLISH" : "UNCERTAIN";
  if (t.direction === -1) return t.adx >= 25 ? "STRONG_BEARISH" : t.adx >= 20 ? "WEAK_BEARISH" : "UNCERTAIN";
  return t.adx < 20 ? "RANGE_BOUND" : "UNCERTAIN";
}

/**
 * Volatility regime from daily bars: ATR% percentile (against the previous `window` days) above 80 = high,
 * below 20 = low; otherwise Bollinger bandwidth rising/falling over 5 bars = expansion/compression.
 */
export function volatilityRegime(daily: Bar[], window = 100): { regime: VolatilityRegime; atrPercentile: number | null } {
  const pr = percentileRank(atrPercent(daily, 14), window);
  const p = last(pr) ?? null;
  if (!isNum(p)) return { regime: "UNKNOWN", atrPercentile: null };
  if (p > 80) return { regime: "HIGH_VOLATILITY", atrPercentile: p };
  if (p < 20) return { regime: "LOW_VOLATILITY", atrPercentile: p };
  const bw = bollinger(daily.map((b) => b.close)).bandwidth;
  const now = last(bw);
  const before = bw[bw.length - 6];
  if (isNum(now) && isNum(before)) {
    if (now > before * 1.1) return { regime: "VOLATILITY_EXPANSION", atrPercentile: p };
    if (now < before * 0.9) return { regime: "VOLATILITY_COMPRESSION", atrPercentile: p };
  }
  return { regime: "NORMAL", atrPercentile: p };
}

/**
 * Broad-market trend (the benchmark's DAILY closes - NIFTY by default): UP when the close and EMA21 are both above
 * EMA50, DOWN when both are below, otherwise SIDEWAYS (0). In the Jan-Nov 2026 replay, setups taken AGAINST this trend
 * lost in every profile (Swing PF 0.63, Intraday 0.66, Positional 0.50, n = 2,268) - research, 30 Nov 2026.
 */
export interface MarketTrend { benchmark: string; direction: 1 | -1 | 0; close: number; ema21: number; ema50: number; asOf: number;
  /** Set when `direction` is the benchmark's move today (%) instead of its daily trend (marketToday). */
  todayPct?: number }

/** Per daily bar: the market trend known once that bar has closed (index j uses bars 0..j only - no look-ahead). */
export function marketTrendSeries(daily: Bar[], benchmark: string): Array<MarketTrend | null> {
  const closes = daily.map((b) => b.close);
  const e21 = ema(closes, 21);
  const e50 = ema(closes, 50);
  return daily.map((b, j) => {
    const c = closes[j], a = e21[j], s = e50[j];
    if (j < 59 || !isNum(c) || !isNum(a) || !isNum(s)) return null;
    return { benchmark, direction: c > s && a > s ? 1 : c < s && a < s ? -1 : 0, close: c, ema21: a, ema50: s, asOf: b.time };
  });
}

/** The market trend from closed daily bars (null = not enough history). */
export function marketTrendOf(daily: Bar[], benchmark: string): MarketTrend | null {
  return marketTrendSeries(daily, benchmark).at(-1) ?? null;
}

/** A smaller move than this (%) today is no direction. */
const TODAY_FLAT_PCT = 0.1;
/** The market judged by its own move today: for intraday setups, which are out before the daily trend matters. */
export function marketToday(trend: MarketTrend | null, changePct: number | null | undefined): MarketTrend | null {
  if (!trend || typeof changePct !== "number" || !Number.isFinite(changePct)) return trend;
  return { ...trend, direction: changePct >= TODAY_FLAT_PCT ? 1 : changePct <= -TODAY_FLAT_PCT ? -1 : 0, todayPct: changePct };
}

/**
 * For setups held for days: an UP daily trend stops blocking a SELL once the market has turned - it is falling today and
 * already below its 21-day average (EMA21 / EMA50 take weeks to cross). Swing SELLs taken against the UP trend did not
 * lose in the long replay (126 trades, about break-even). A DOWN trend keeps blocking BUYs: that was not tested.
 */
export function marketTurned(trend: MarketTrend | null, changePct: number | null | undefined): MarketTrend | null {
  if (!trend || trend.direction !== 1 || typeof changePct !== "number" || !Number.isFinite(changePct)) return trend;
  const now = trend.close * (1 + changePct / 100);
  return changePct <= -TODAY_FLAT_PCT && now < trend.ema21 ? { ...trend, direction: 0 } : trend;
}

/** Market regime labels (Futures V5 Phase 6) - a description of conditions, never a signal on its own. */
export type MarketRegimeLabel = "BULL_TREND" | "BEAR_TREND" | "SIDEWAYS" | "HIGH_VOLATILITY" | "LOW_VOLATILITY" | "TREND_EXHAUSTION" | "REGIME_TRANSITION";

export interface MarketRegimeRead {
  label: MarketRegimeLabel;
  /** Every condition that applies (the label is the most important one). */
  flags: MarketRegimeLabel[];
  trend: 1 | -1 | 0 | null;
  vix: number | null;
  /** India VIX percentile against the previous `window` closed daily bars (0-100). */
  vixPercentile: number | null;
  /** Share of stock underlyings closing above their 20-day average (0-1). */
  breadth: number | null;
}

/**
 * Pure regime read from closed daily data. Priority: HIGH_VOLATILITY (VIX >= 18 or VIX percentile >= 80) >
 * REGIME_TRANSITION (NIFTY trend direction changed within the last 5 sessions) > TREND_EXHAUSTION (trend against
 * breadth: up-trend with breadth <= 40%, down-trend with breadth >= 60%) > BULL / BEAR trend > LOW_VOLATILITY
 * (VIX < 13 and percentile <= 20) > SIDEWAYS. Thresholds are research settings (H01-H03), not validated rules.
 */
export function marketRegime(input: { trendSeries: Array<MarketTrend | null>; vixDaily: Bar[]; breadth: number | null; window?: number }): MarketRegimeRead {
  const window = input.window ?? 250;
  const t = input.trendSeries.at(-1) ?? null;
  const trend = t ? t.direction : null;
  const v = input.vixDaily.at(-1)?.close ?? null;
  const hist = input.vixDaily.slice(-window - 1, -1).map((b) => b.close);
  const vixPercentile = v !== null && hist.length >= 20 ? (100 * hist.filter((x) => x < v).length) / hist.length : null;
  const recent = input.trendSeries.slice(-6).map((x) => x?.direction ?? null).filter((x): x is 1 | -1 | 0 => x !== null);
  const transition = recent.length >= 2 && new Set(recent.filter((x) => x !== 0)).size > 1;
  const b = input.breadth;
  const flags: MarketRegimeLabel[] = [];
  if ((v !== null && v >= 18) || (vixPercentile !== null && vixPercentile >= 80)) flags.push("HIGH_VOLATILITY");
  if (transition) flags.push("REGIME_TRANSITION");
  if (b !== null && ((trend === 1 && b <= 0.4) || (trend === -1 && b >= 0.6))) flags.push("TREND_EXHAUSTION");
  if (trend === 1) flags.push("BULL_TREND");
  if (trend === -1) flags.push("BEAR_TREND");
  if (v !== null && v < 13 && (vixPercentile === null || vixPercentile <= 20)) flags.push("LOW_VOLATILITY");
  if (trend === 0 || trend === null) flags.push("SIDEWAYS");
  return { label: flags[0] ?? "SIDEWAYS", flags, trend, vix: v, vixPercentile, breadth: b };
}

/** Share of the given daily series whose last close is above its 20-day average (null with fewer than 10 usable). */
export function breadthOf(series: Bar[][]): number | null {
  let up = 0, n = 0;
  for (const bars of series) {
    if (bars.length < 20) continue;
    const last20 = bars.slice(-20);
    const avg = last20.reduce((a, x) => a + x.close, 0) / 20;
    n++;
    if (bars[bars.length - 1].close > avg) up++;
  }
  return n >= 10 ? up / n : null;
}
