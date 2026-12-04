import type { Bar, Series } from "../types/futures.types.js";
import { isNum } from "../calculations/core.js";
import { ema, lag, nulls, rolling, rollingMax, rollingMin, sma, subtract } from "./series.js";

/**
 * Momentum oscillators (spec §11). Bars must be closed candles. These are highly correlated with each other and
 * with trend measures - a scorer must count them as one evidence group, not as independent confirmations.
 */

/**
 * Wilder RSI = 100 - 100 / (1 + avgGain / avgLoss). Averages seeded with the simple mean of the first n changes
 * (first value at bar n), then Wilder-smoothed. Flat window (no gains, no losses) = 50; no losses = 100.
 * Same convention as marketState.service rsi() - the tests check they agree.
 */
export function rsi(closes: Series, n = 14): Series {
  const out = nulls(closes.length);
  let gain = 0;
  let loss = 0;
  let count = 0;
  for (let i = 1; i < closes.length; i++) {
    const c = closes[i];
    const p = closes[i - 1];
    if (!isNum(c) || !isNum(p)) {
      gain = 0;
      loss = 0;
      count = 0;
      continue;
    }
    const change = c - p;
    count++;
    if (count <= n) {
      gain += Math.max(change, 0);
      loss += Math.max(-change, 0);
      if (count < n) continue;
      gain /= n;
      loss /= n;
    } else {
      gain = (gain * (n - 1) + Math.max(change, 0)) / n;
      loss = (loss * (n - 1) + Math.max(-change, 0)) / n;
    }
    out[i] = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

/** MACD = EMA(fast) - EMA(slow); signal = EMA(signal) of MACD; histogram = MACD - signal. */
export function macd(closes: Series, fast = 12, slow = 26, signalPeriod = 9): { macd: Series; signal: Series; histogram: Series } {
  const line = subtract(ema(closes, fast), ema(closes, slow));
  const signal = ema(line, signalPeriod);
  return { macd: line, signal, histogram: subtract(line, signal) };
}

/** 100 * (x - lowest) / (highest - lowest) over n; null when the range is zero. */
function stochOf(x: Series, lowest: Series, highest: Series): Series {
  return x.map((v, i) => {
    const lo = lowest[i];
    const hi = highest[i];
    return isNum(v) && isNum(lo) && isNum(hi) && hi !== lo ? (100 * (v - lo)) / (hi - lo) : null;
  });
}

/**
 * Stochastic (kPeriod, kSmoothing, dPeriod) = (14, 3, 3):
 * raw %K = 100 * (C - LL_k) / (HH_k - LL_k); %K = SMA(raw, kSmoothing); %D = SMA(%K, dPeriod).
 */
export function stochastic(bars: Bar[], kPeriod = 14, kSmoothing = 3, dPeriod = 3): { k: Series; d: Series } {
  const raw = stochOf(bars.map((b) => b.close), rollingMin(bars.map((b) => b.low), kPeriod), rollingMax(bars.map((b) => b.high), kPeriod));
  const k = sma(raw, kSmoothing);
  return { k, d: sma(k, dPeriod) };
}

/** Stochastic RSI (rsiPeriod, stochPeriod, kSmoothing, dPeriod) = (14, 14, 3, 3): the stochastic formula applied to RSI. */
export function stochasticRsi(closes: Series, rsiPeriod = 14, stochPeriod = 14, kSmoothing = 3, dPeriod = 3): { k: Series; d: Series } {
  const r = rsi(closes, rsiPeriod);
  const raw = stochOf(r, rollingMin(r, stochPeriod), rollingMax(r, stochPeriod));
  const k = sma(raw, kSmoothing);
  return { k, d: sma(k, dPeriod) };
}

/** Typical price (H + L + C) / 3. */
export const typicalPrice = (bars: Bar[]): Series => bars.map((b) => (isNum(b.high) && isNum(b.low) && isNum(b.close) ? (b.high + b.low + b.close) / 3 : null));

/** CCI = (TP - SMA(TP, n)) / (0.015 * mean absolute deviation of TP from that SMA over n). */
export function cci(bars: Bar[], n = 20): Series {
  const tp = typicalPrice(bars);
  return rolling(tp, n, (w) => {
    const m = w.reduce((s, v) => s + v, 0) / n;
    const mad = w.reduce((s, v) => s + Math.abs(v - m), 0) / n;
    return mad === 0 ? null : (w[w.length - 1] - m) / (0.015 * mad);
  });
}

/** Williams %R = -100 * (HH_n - C) / (HH_n - LL_n), in [-100, 0]. */
export function williamsR(bars: Bar[], n = 14): Series {
  const hh = rollingMax(bars.map((b) => b.high), n);
  const ll = rollingMin(bars.map((b) => b.low), n);
  return bars.map((b, i) => {
    const hi = hh[i];
    const lo = ll[i];
    return isNum(hi) && isNum(lo) && hi !== lo ? (-100 * (hi - b.close)) / (hi - lo) : null;
  });
}

/** ROC = 100 * (C_t / C_{t-n} - 1). */
export function roc(closes: Series, n = 12): Series {
  const past = lag(closes, n);
  return closes.map((c, i) => {
    const p = past[i];
    return isNum(c) && isNum(p) && p !== 0 ? 100 * (c / p - 1) : null;
  });
}

/** Momentum = C_t - C_{t-n}. */
export function momentum(closes: Series, n = 10): Series {
  return subtract(closes, lag(closes, n));
}
