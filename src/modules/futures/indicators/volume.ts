import type { Bar, Series } from "../types/futures.types.js";
import { isNum } from "../calculations/core.js";
import { nulls, rolling, rollingSum, sma } from "./series.js";
import { typicalPrice } from "./oscillators.js";

/**
 * Volume indicators (spec §11). Bars must be closed candles. A bar with null volume (index spot) yields null - never
 * an assumed volume.
 */

const vol = (bars: Bar[]): Series => bars.map((b) => (isNum(b.volume) && b.volume >= 0 ? b.volume : null));

/** IST trading-session key (YYYY-MM-DD in Asia/Kolkata) - the default VWAP reset boundary. */
export function istSessionKey(time: number): string {
  return new Date(time + 5.5 * 3_600_000).toISOString().slice(0, 10);
}

/**
 * Session VWAP = sum(TP * V) / sum(V), cumulative within each session and reset when `sessionKey` changes.
 * Null until the session has traded volume.
 */
export function sessionVwap(bars: Bar[], sessionKey: (time: number) => string = istSessionKey): Series {
  const tp = typicalPrice(bars);
  const v = vol(bars);
  const out = nulls(bars.length);
  let key: string | null = null;
  let pv = 0;
  let cumulative = 0;
  for (let i = 0; i < bars.length; i++) {
    const k = sessionKey(bars[i].time);
    if (k !== key) {
      key = k;
      pv = 0;
      cumulative = 0;
    }
    if (isNum(tp[i]) && isNum(v[i])) {
      pv += (tp[i] as number) * (v[i] as number);
      cumulative += v[i] as number;
    }
    out[i] = cumulative > 0 ? pv / cumulative : null;
  }
  return out;
}

/** VWAP anchored at bar `anchorIndex` (a swing or event bar), cumulative from there on; null before the anchor. */
export function anchoredVwap(bars: Bar[], anchorIndex: number): Series {
  if (!Number.isInteger(anchorIndex) || anchorIndex < 0 || anchorIndex >= bars.length) return nulls(bars.length);
  const tp = typicalPrice(bars);
  const v = vol(bars);
  const out = nulls(bars.length);
  let pv = 0;
  let cumulative = 0;
  for (let i = anchorIndex; i < bars.length; i++) {
    if (isNum(tp[i]) && isNum(v[i])) {
      pv += (tp[i] as number) * (v[i] as number);
      cumulative += v[i] as number;
    }
    out[i] = cumulative > 0 ? pv / cumulative : null;
  }
  return out;
}

/** OBV_t = OBV_{t-1} + sign(C_t - C_{t-1}) * V_t, starting at 0 on the first bar. A missing volume breaks the series. */
export function obv(bars: Bar[]): Series {
  const out = nulls(bars.length);
  let value: number | null = null;
  for (let i = 0; i < bars.length; i++) {
    const v = bars[i].volume;
    if (!isNum(v)) {
      value = null;
      continue;
    }
    value = value === null ? 0 : value + Math.sign(bars[i].close - bars[i - 1].close) * v;
    out[i] = value;
  }
  return out;
}

/**
 * Money Flow Index(n): raw flow = TP * V, positive when TP rises vs the previous bar, negative when it falls
 * (unchanged TP counts as neither). MFI = 100 - 100 / (1 + sumPositive / sumNegative); 100 when there is no negative
 * flow; null when there is no flow at all.
 */
export function mfi(bars: Bar[], n = 14): Series {
  const tp = typicalPrice(bars);
  const v = vol(bars);
  const pos: Series = nulls(bars.length);
  const neg: Series = nulls(bars.length);
  for (let i = 1; i < bars.length; i++) {
    if (!isNum(tp[i]) || !isNum(tp[i - 1]) || !isNum(v[i])) continue;
    const flow = (tp[i] as number) * (v[i] as number);
    pos[i] = (tp[i] as number) > (tp[i - 1] as number) ? flow : 0;
    neg[i] = (tp[i] as number) < (tp[i - 1] as number) ? flow : 0;
  }
  const sp = rollingSum(pos, n);
  const sn = rollingSum(neg, n);
  return sp.map((p, i) => {
    const q = sn[i];
    if (!isNum(p) || !isNum(q)) return null;
    if (q === 0) return p === 0 ? null : 100;
    return 100 - 100 / (1 + p / q);
  });
}

/** Money-flow multiplier ((C - L) - (H - C)) / (H - L); 0 for a zero-range bar. */
function moneyFlowVolume(bars: Bar[]): Series {
  return bars.map((b) => {
    if (!isNum(b.volume)) return null;
    const range = b.high - b.low;
    const multiplier = range === 0 ? 0 : (b.close - b.low - (b.high - b.close)) / range;
    return multiplier * b.volume;
  });
}

/** Chaikin Money Flow(n) = sum(MFV) / sum(V) over n; null when the window has no volume. */
export function cmf(bars: Bar[], n = 20): Series {
  const mfv = rollingSum(moneyFlowVolume(bars), n);
  const v = rollingSum(vol(bars), n);
  return mfv.map((m, i) => (isNum(m) && isNum(v[i]) && (v[i] as number) > 0 ? m / (v[i] as number) : null));
}

/** Accumulation/Distribution line: cumulative money-flow volume. A missing volume breaks the series. */
export function accumulationDistribution(bars: Bar[]): Series {
  const mfv = moneyFlowVolume(bars);
  const out = nulls(bars.length);
  let value: number | null = null;
  for (let i = 0; i < bars.length; i++) {
    if (!isNum(mfv[i])) {
      value = null;
      continue;
    }
    value = (value ?? 0) + (mfv[i] as number);
    out[i] = value;
  }
  return out;
}

/** Volume moving average (SMA of volume). */
export const volumeMa = (bars: Bar[], n = 20): Series => sma(vol(bars), n);

/** RVOL = V_t / average of the n bars BEFORE t (the current bar is not part of its own baseline). */
export function relativeVolume(bars: Bar[], n = 20): Series {
  const v = vol(bars);
  const baseline = rolling(v, n, (w) => w.reduce((s, x) => s + x, 0) / n);
  return v.map((x, i) => {
    const b = i > 0 ? baseline[i - 1] : null;
    return isNum(x) && isNum(b) && b > 0 ? x / b : null;
  });
}

/**
 * Comparable-period RVOL for intraday bars: V_t / average volume of the previous `n` bars in the SAME slot
 * (e.g. the 09:15 5-minute bar of previous sessions), so the opening rush isn't compared with lunchtime.
 */
export function comparableRelativeVolume(bars: Bar[], n = 20, slotKey: (time: number) => string = istTimeOfDay): Series {
  const history = new Map<string, number[]>();
  return bars.map((bar) => {
    const key = slotKey(bar.time);
    const past = history.get(key) ?? [];
    const v = bar.volume;
    const result = isNum(v) && past.length >= n ? (() => {
      const avg = past.slice(-n).reduce((s, x) => s + x, 0) / n;
      return avg > 0 ? v / avg : null;
    })() : null;
    if (isNum(v)) history.set(key, [...past, v].slice(-n));
    return result;
  });
}

/** HH:MM in IST - the default intraday slot key. */
export function istTimeOfDay(time: number): string {
  return new Date(time + 5.5 * 3_600_000).toISOString().slice(11, 16);
}

export interface VolumeProfileBin {
  low: number;
  high: number;
  volume: number;
}

/**
 * Volume profile over `bins` equal price bins spanning the bars' range. Bar data has no per-price volume, so each
 * bar's volume is spread uniformly across its own high-low range (an approximation - tick data would be exact).
 * Returns the bins and the point-of-control index (highest-volume bin); null when there is no volume or no range.
 */
export function volumeProfile(bars: Bar[], bins = 24): { bins: VolumeProfileBin[]; pocIndex: number } | null {
  const valid = bars.filter((b) => isNum(b.volume) && (b.volume as number) > 0);
  if (valid.length === 0 || !Number.isInteger(bins) || bins < 1) return null;
  const lo = Math.min(...valid.map((b) => b.low));
  const hi = Math.max(...valid.map((b) => b.high));
  if (!(hi > lo)) return null;
  const width = (hi - lo) / bins;
  const out: VolumeProfileBin[] = Array.from({ length: bins }, (_, i) => ({ low: lo + i * width, high: lo + (i + 1) * width, volume: 0 }));
  for (const b of valid) {
    const volume = b.volume as number;
    if (b.high === b.low) {
      out[Math.min(bins - 1, Math.floor((b.low - lo) / width))].volume += volume;
      continue;
    }
    for (const bin of out) {
      const overlap = Math.min(b.high, bin.high) - Math.max(b.low, bin.low);
      if (overlap > 0) bin.volume += (volume * overlap) / (b.high - b.low);
    }
  }
  let pocIndex = 0;
  out.forEach((bin, i) => {
    if (bin.volume > out[pocIndex].volume) pocIndex = i;
  });
  return { bins: out, pocIndex };
}
