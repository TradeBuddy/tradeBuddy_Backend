import type { Bar, Series } from "../types/futures.types.js";
import { isNum } from "../calculations/core.js";
import { lag, nulls, rollingMax, rollingMin } from "./series.js";
import { atr } from "./volatility.js";

/**
 * Trend indicators (spec §11): DMI/ADX, Supertrend, Parabolic SAR, Ichimoku. Bars must be closed candles.
 */

export interface Dmi {
  plusDi: Series;
  minusDi: Series;
  adx: Series;
}

/**
 * Wilder DMI/ADX(n):
 *  +DM = up move if up > down and up > 0, else 0; -DM likewise (up = H - H_prev, down = L_prev - L).
 *  TR, +DM, -DM from bar 1 on; Wilder sum-smoothing S_t = S_{t-1} - S_{t-1}/n + x_t, seeded with the sum of the first n.
 *  +DI = 100 * S(+DM) / S(TR); -DI likewise; DX = 100 * |+DI - -DI| / (+DI + -DI).
 *  ADX = mean of the first n DX values, then Wilder-smoothed.
 * First DI at bar n, first ADX at bar 2n - 1. Same convention as marketState.service adx() - the tests check they agree.
 */
export function dmi(bars: Bar[], n = 14): Dmi {
  const plusDi = nulls(bars.length);
  const minusDi = nulls(bars.length);
  const adx = nulls(bars.length);
  if (bars.length < n + 1) return { plusDi, minusDi, adx };
  let trS = 0;
  let plusS = 0;
  let minusS = 0;
  const dx: number[] = [];
  let adxValue: number | null = null;
  for (let i = 1; i < bars.length; i++) {
    const { high, low } = bars[i];
    const prev = bars[i - 1];
    const tr = Math.max(high - low, Math.abs(high - prev.close), Math.abs(low - prev.close));
    const up = high - prev.high;
    const down = prev.low - low;
    const pdm = up > down && up > 0 ? up : 0;
    const mdm = down > up && down > 0 ? down : 0;
    if (i <= n) {
      trS += tr;
      plusS += pdm;
      minusS += mdm;
      if (i < n) continue;
    } else {
      trS = trS - trS / n + tr;
      plusS = plusS - plusS / n + pdm;
      minusS = minusS - minusS / n + mdm;
    }
    const p = trS > 0 ? (100 * plusS) / trS : 0;
    const m = trS > 0 ? (100 * minusS) / trS : 0;
    plusDi[i] = p;
    minusDi[i] = m;
    dx.push(p + m > 0 ? (100 * Math.abs(p - m)) / (p + m) : 0);
    if (dx.length === n) adxValue = dx.reduce((s, v) => s + v, 0) / n;
    else if (dx.length > n) adxValue = (adxValue! * (n - 1) + dx[dx.length - 1]) / n;
    if (adxValue !== null) adx[i] = adxValue;
  }
  return { plusDi, minusDi, adx };
}

export interface Supertrend {
  /** The active band: lower band in an uptrend, upper band in a downtrend. */
  line: Series;
  /** 1 = bullish, -1 = bearish. */
  direction: Array<1 | -1 | null>;
}

/**
 * Supertrend(atrPeriod = 10, multiplier = 3) on hl2 = (H + L) / 2 with Wilder ATR:
 *  basicUpper = hl2 + m * ATR, basicLower = hl2 - m * ATR
 *  finalLower_t = C_{t-1} > finalLower_{t-1} ? max(basicLower, finalLower_{t-1}) : basicLower   (ratchets up only)
 *  finalUpper_t = C_{t-1} < finalUpper_{t-1} ? min(basicUpper, finalUpper_{t-1}) : basicUpper   (ratchets down only)
 *  direction flips to bullish when C closes above the previous final upper band, bearish below the previous final lower.
 * The first bar with an ATR starts bullish by convention.
 */
export function supertrend(bars: Bar[], atrPeriod = 10, multiplier = 3): Supertrend {
  const a = atr(bars, atrPeriod);
  const line = nulls(bars.length);
  const direction: Array<1 | -1 | null> = new Array(bars.length).fill(null);
  let upper: number | null = null;
  let lower: number | null = null;
  let dir: 1 | -1 = 1;
  for (let i = 0; i < bars.length; i++) {
    const atrValue = a[i];
    if (!isNum(atrValue)) continue;
    const hl2 = (bars[i].high + bars[i].low) / 2;
    const basicUpper = hl2 + multiplier * atrValue;
    const basicLower = hl2 - multiplier * atrValue;
    const prevClose = i > 0 ? bars[i - 1].close : null;
    if (upper === null || lower === null || prevClose === null) {
      upper = basicUpper;
      lower = basicLower;
      dir = 1;
    } else {
      const prevUpper: number = upper;
      const prevLower: number = lower;
      lower = prevClose > prevLower ? Math.max(basicLower, prevLower) : basicLower;
      upper = prevClose < prevUpper ? Math.min(basicUpper, prevUpper) : basicUpper;
      if (dir === -1 && bars[i].close > prevUpper) dir = 1;
      else if (dir === 1 && bars[i].close < prevLower) dir = -1;
    }
    direction[i] = dir;
    line[i] = dir === 1 ? lower : upper;
  }
  return { line, direction };
}

/**
 * Parabolic SAR (start = 0.02, step = 0.02, maximum = 0.20), Wilder:
 *  SAR_t = SAR_{t-1} + AF * (EP - SAR_{t-1}), then clamped so it never sits inside the previous two bars' range.
 *  EP = extreme point of the current trend; AF += step on each new EP, capped at maximum.
 *  A close-independent reversal happens when the bar's low (uptrend) or high (downtrend) crosses the SAR; the new SAR
 *  is the old EP. Initial trend from the direction of the second bar's close.
 */
export function parabolicSar(bars: Bar[], start = 0.02, step = 0.02, maximum = 0.2): { sar: Series; direction: Array<1 | -1 | null> } {
  const sar = nulls(bars.length);
  const direction: Array<1 | -1 | null> = new Array(bars.length).fill(null);
  if (bars.length < 2) return { sar, direction };
  let up = bars[1].close >= bars[0].close;
  let value = up ? bars[0].low : bars[0].high;
  let ep = up ? Math.max(bars[0].high, bars[1].high) : Math.min(bars[0].low, bars[1].low);
  let af = start;
  sar[1] = value;
  direction[1] = up ? 1 : -1;
  for (let i = 2; i < bars.length; i++) {
    const b = bars[i];
    value = value + af * (ep - value);
    if (up) {
      value = Math.min(value, bars[i - 1].low, bars[i - 2].low);
      if (b.low < value) {
        up = false;
        value = ep;
        ep = b.low;
        af = start;
      } else if (b.high > ep) {
        ep = b.high;
        af = Math.min(af + step, maximum);
      }
    } else {
      value = Math.max(value, bars[i - 1].high, bars[i - 2].high);
      if (b.high > value) {
        up = true;
        value = ep;
        ep = b.high;
        af = start;
      } else if (b.low < ep) {
        ep = b.low;
        af = Math.min(af + step, maximum);
      }
    }
    sar[i] = value;
    direction[i] = up ? 1 : -1;
  }
  return { sar, direction };
}

export interface Ichimoku {
  tenkan: Series;
  kijun: Series;
  /** Leading spans as computed AT bar t (they are drawn `displacement` bars ahead). */
  senkouA: Series;
  senkouB: Series;
  /** The cloud that applies AT bar t: the spans computed `displacement` bars earlier. Use these as features. */
  cloudA: Series;
  cloudB: Series;
}

/**
 * Ichimoku (9, 26, 52): tenkan = mid of the 9-bar range, kijun = mid of the 26-bar range,
 * senkouA = (tenkan + kijun) / 2, senkouB = mid of the 52-bar range; cloud at t = spans from t - displacement.
 * Chikou (close drawn 26 bars back) is omitted: aligning it with bar t needs a future close - look-ahead.
 */
export function ichimoku(bars: Bar[], conversion = 9, base = 26, spanB = 52, displacement = 26): Ichimoku {
  const highs = bars.map((b) => b.high);
  const lows = bars.map((b) => b.low);
  const mid = (n: number) => {
    const hh = rollingMax(highs, n);
    const ll = rollingMin(lows, n);
    return hh.map((h, i) => (isNum(h) && isNum(ll[i]) ? (h + (ll[i] as number)) / 2 : null));
  };
  const tenkan = mid(conversion);
  const kijun = mid(base);
  const senkouA = tenkan.map((t, i) => (isNum(t) && isNum(kijun[i]) ? (t + (kijun[i] as number)) / 2 : null));
  const senkouB = mid(spanB);
  return { tenkan, kijun, senkouA, senkouB, cloudA: lag(senkouA, displacement), cloudB: lag(senkouB, displacement) };
}
