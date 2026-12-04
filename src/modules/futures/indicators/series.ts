import type { Series } from "../types/futures.types.js";
import { isNum } from "../calculations/core.js";

/**
 * Series helpers and moving averages (spec §11). Every output is aligned 1:1 with its input; a value is `null`
 * until its full window of valid inputs exists, and a missing input resets the window (no averaging across gaps).
 *
 * Inputs must be CLOSED candles only - pass the still-forming bar and every indicator will repaint.
 */

export const nulls = (length: number): Series => new Array<number | null>(length).fill(null);

/** Applies `fn` to every full window of `n` consecutive valid values; null elsewhere. */
export function rolling(values: Series, n: number, fn: (window: number[]) => number | null): Series {
  if (!Number.isInteger(n) || n < 1) throw new Error(`window must be a positive integer, got ${n}`);
  const out = nulls(values.length);
  let run = 0;
  for (let i = 0; i < values.length; i++) {
    run = isNum(values[i]) ? run + 1 : 0;
    if (run >= n) out[i] = fn(values.slice(i - n + 1, i + 1) as number[]);
  }
  return out;
}

export const rollingSum = (values: Series, n: number) => rolling(values, n, (w) => w.reduce((s, v) => s + v, 0));
export const rollingMax = (values: Series, n: number) => rolling(values, n, (w) => Math.max(...w));
export const rollingMin = (values: Series, n: number) => rolling(values, n, (w) => Math.min(...w));

/** Rolling standard deviation. Population (n) by default, matching the Bollinger Bands convention. */
export function rollingStd(values: Series, n: number, sample = false): Series {
  return rolling(values, n, (w) => {
    if (sample && w.length < 2) return null;
    const m = w.reduce((s, v) => s + v, 0) / w.length;
    return Math.sqrt(w.reduce((s, v) => s + (v - m) ** 2, 0) / (sample ? w.length - 1 : w.length));
  });
}

/** Shifts a series right by `k` bars (value at i = input at i - k). Never shifts left: that would read the future. */
export function lag(values: Series, k: number): Series {
  if (!Number.isInteger(k) || k < 0) throw new Error(`lag must be a non-negative integer, got ${k}`);
  return values.map((_, i) => (i - k >= 0 ? values[i - k] : null));
}

/** Element-wise a - b (null where either is null). */
export const subtract = (a: Series, b: Series): Series => a.map((v, i) => (isNum(v) && isNum(b[i]) ? v - (b[i] as number) : null));

/** SMA = sum(values over n) / n. */
export function sma(values: Series, n: number): Series {
  return rolling(values, n, (w) => w.reduce((s, v) => s + v, 0) / n);
}

/**
 * EMA_t = price_t * a + EMA_{t-1} * (1 - a), a = 2 / (n + 1). Seeded with the SMA of the first n valid values
 * (first output at the n-th valid bar); a gap in the input restarts the seed.
 */
export function ema(values: Series, n: number): Series {
  return smooth(values, n, 2 / (n + 1));
}

/**
 * Wilder's smoothing (RMA): RMA_t = (RMA_{t-1} * (n - 1) + x_t) / n, i.e. an EMA with a = 1/n, seeded with the SMA
 * of the first n values. Used by ATR, RSI and DMI/ADX.
 */
export function wilder(values: Series, n: number): Series {
  return smooth(values, n, 1 / n);
}

function smooth(values: Series, n: number, alpha: number): Series {
  if (!Number.isInteger(n) || n < 1) throw new Error(`period must be a positive integer, got ${n}`);
  const out = nulls(values.length);
  let seed: number[] = [];
  let prev: number | null = null;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!isNum(v)) {
      seed = [];
      prev = null;
      continue;
    }
    if (prev === null) {
      seed.push(v);
      if (seed.length === n) {
        prev = seed.reduce((s, x) => s + x, 0) / n;
        out[i] = prev;
      }
      continue;
    }
    prev = v * alpha + prev * (1 - alpha);
    out[i] = prev;
  }
  return out;
}

/** WMA = sum(price_i * weight_i) / sum(weights), weights 1..n with the most recent bar weighted n. */
export function wma(values: Series, n: number): Series {
  const denominator = (n * (n + 1)) / 2;
  return rolling(values, n, (w) => w.reduce((s, v, j) => s + v * (j + 1), 0) / denominator);
}

/** Slope per bar of a series over `k` bars: (x_t - x_{t-k}) / k. */
export function slope(values: Series, k = 1): Series {
  return values.map((v, i) => (i >= k && isNum(v) && isNum(values[i - k]) ? (v - (values[i - k] as number)) / k : null));
}
