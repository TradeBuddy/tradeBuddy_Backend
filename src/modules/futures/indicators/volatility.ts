import type { Bar, Series } from "../types/futures.types.js";
import { isNum } from "../calculations/core.js";
import { ema, lag, nulls, rolling, rollingMax, rollingMin, rollingStd, sma, wilder } from "./series.js";

/**
 * Volatility and channel indicators (spec §11). Bars must be closed candles.
 */

/**
 * TrueRange_t = max(H - L, |H - C_{t-1}|, |L - C_{t-1}|). The first bar has no previous close, so its TR is H - L
 * (the TradingView convention).
 */
export function trueRange(bars: Bar[]): Series {
  return bars.map((bar, i) => {
    if (!isNum(bar.high) || !isNum(bar.low)) return null;
    if (i === 0) return bar.high - bar.low;
    const prevClose = bars[i - 1].close;
    if (!isNum(prevClose)) return null;
    return Math.max(bar.high - bar.low, Math.abs(bar.high - prevClose), Math.abs(bar.low - prevClose));
  });
}

/** ATR = Wilder-smoothed true range (first value at bar n-1, seeded with the SMA of the first n TRs). */
export function atr(bars: Bar[], n = 14): Series {
  return wilder(trueRange(bars), n);
}

/** ATR as a percentage of close. */
export function atrPercent(bars: Bar[], n = 14): Series {
  return atr(bars, n).map((a, i) => (isNum(a) && bars[i].close > 0 ? (100 * a) / bars[i].close : null));
}

export interface Bands {
  middle: Series;
  upper: Series;
  lower: Series;
}

/** Bollinger: middle = SMA(n); upper/lower = middle +/- k * population std dev(n). */
export function bollinger(closes: Series, n = 20, k = 2): Bands & { bandwidth: Series; percentB: Series } {
  const middle = sma(closes, n);
  const sd = rollingStd(closes, n, false);
  const upper = middle.map((m, i) => (isNum(m) && isNum(sd[i]) ? m + k * (sd[i] as number) : null));
  const lower = middle.map((m, i) => (isNum(m) && isNum(sd[i]) ? m - k * (sd[i] as number) : null));
  const bandwidth = middle.map((m, i) => (isNum(m) && m !== 0 && isNum(upper[i]) ? ((upper[i] as number) - (lower[i] as number)) / m : null));
  const percentB = closes.map((c, i) => {
    const u = upper[i];
    const l = lower[i];
    return isNum(c) && isNum(u) && isNum(l) && u !== l ? (c - l) / (u - l) : null;
  });
  return { middle, upper, lower, bandwidth, percentB };
}

/** Keltner: middle = EMA(emaPeriod) of close; upper/lower = middle +/- multiplier * ATR(atrPeriod). */
export function keltner(bars: Bar[], emaPeriod = 20, atrPeriod = 10, multiplier = 2): Bands {
  const middle = ema(bars.map((b) => b.close), emaPeriod);
  const a = atr(bars, atrPeriod);
  return {
    middle,
    upper: middle.map((m, i) => (isNum(m) && isNum(a[i]) ? m + multiplier * (a[i] as number) : null)),
    lower: middle.map((m, i) => (isNum(m) && isNum(a[i]) ? m - multiplier * (a[i] as number) : null)),
  };
}

/**
 * Donchian: upper = highest high, lower = lowest low over `n` bars.
 * `excludeCurrent` (default true) uses the n bars BEFORE the current one - required whenever the level is a
 * breakout reference, otherwise the current bar could never close above its own channel.
 */
export function donchian(bars: Bar[], n = 20, excludeCurrent = true): Bands {
  const highs = bars.map((b) => b.high);
  const lows = bars.map((b) => b.low);
  const shift = excludeCurrent ? 1 : 0;
  const upper = lag(rollingMax(highs, n), shift);
  const lower = lag(rollingMin(lows, n), shift);
  const middle = upper.map((u, i) => (isNum(u) && isNum(lower[i]) ? (u + (lower[i] as number)) / 2 : null));
  return { middle, upper, lower };
}

/** Log returns ln(C_t / C_{t-1}); null for the first bar and non-positive prices. */
export function logReturns(closes: Series): Series {
  return closes.map((c, i) => {
    const p = i > 0 ? closes[i - 1] : null;
    return isNum(c) && isNum(p) && c > 0 && p > 0 ? Math.log(c / p) : null;
  });
}

/** Historical volatility: sample std of n log returns x sqrt(periodsPerYear), as a fraction (0.18 = 18%). */
export function historicalVolatility(closes: Series, n = 20, periodsPerYear = 252): Series {
  return rollingStd(logReturns(closes), n, true).map((sd) => (isNum(sd) ? sd * Math.sqrt(periodsPerYear) : null));
}

/**
 * Percentile rank of each value against the `window` observations BEFORE it: 100 * #{previous < current} / window.
 * The current value is not part of its own reference set. Used for volatility percentile (window 252 daily bars)
 * and India VIX percentile.
 */
export function percentileRank(values: Series, window = 252): Series {
  const reference = lag(values, 1);
  const out = nulls(values.length);
  const counted = rolling(reference, window, () => 0);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!isNum(v) || counted[i] === null) continue;
    const prior = reference.slice(i - window + 1, i + 1) as number[];
    out[i] = (100 * prior.filter((x) => x < v).length) / window;
  }
  return out;
}
