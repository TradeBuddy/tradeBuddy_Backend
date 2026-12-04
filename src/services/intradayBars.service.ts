import { istDateKey } from "../utils/marketHours.js";

/**
 * Rolling intraday bars built from live underlying ticks (audit DYN-1/DYN-2,
 * §§12, 28). The regime previously saw only whole-session numbers (today's
 * open/high/low), so it could neither see a fresh consolidation after a
 * morning spike nor a breakout out of a mid-day range that doesn't make a
 * new day high. These bars give the engine the recent window.
 */
export interface Bar {
  t: number; // minute start
  open: number;
  high: number;
  low: number;
  close: number;
  /** Volume traded within this minute (from the cumulative day volume). */
  volume: number | null;
}

export interface IntradayState {
  asOf: string;
  bars: number;
  /** % returns over the window. */
  ret5m: number | null;
  ret15m: number | null;
  ret60m: number | null;
  /** % per minute over the last 5 minutes, and its change vs the 5 before. */
  velocityPctPerMin: number | null;
  accelerationPctPerMin2: number | null;
  range30mPercent: number | null;
  /** The most recent consolidation box (excluding the last few minutes) and whether price is still in it. */
  box: { high: number; low: number; minutes: number; rangePercent: number } | null;
  consolidating: boolean;
  boxBreak: "UP" | "DOWN" | null;
  /** Last 5 minutes' volume vs the box's per-minute average. Null without volume (indices). */
  volumeSurge: number | null;
  /** Direction on each timeframe: 1m/3m/5m/15m/30m/60m. */
  timeframes: Record<"1m" | "3m" | "5m" | "15m" | "30m" | "60m", "UP" | "DOWN" | "FLAT" | null>;
}

const MAX_BARS = 400;
const BOX_MINUTES = 30;
const BOX_EXCLUDE_RECENT = 3;
const BOX_MAX_RANGE_PCT = 0.4;
const BREAK_MARGIN_PCT = 0.08;

const round = (value: number, digits = 3) => Math.round(value * 10 ** digits) / 10 ** digits;

export class IntradayBarStore {
  private readonly bars = new Map<string, Bar[]>();
  private readonly lastCumVolume = new Map<string, { session: string; volume: number }>();

  record(key: string, ltp: number, cumulativeVolume: number | null, t: number): void {
    if (!(ltp > 0)) return;
    const minute = Math.floor(t / 60_000) * 60_000;
    const session = istDateKey(new Date(t));
    let list = this.bars.get(key) ?? [];
    if (list.length && istDateKey(new Date(list[list.length - 1].t)) !== session) list = [];

    let minuteVolume: number | null = null;
    if (cumulativeVolume !== null && cumulativeVolume > 0) {
      const previous = this.lastCumVolume.get(key);
      minuteVolume = previous && previous.session === session ? Math.max(0, cumulativeVolume - previous.volume) : 0;
      this.lastCumVolume.set(key, { session, volume: cumulativeVolume });
    }

    const last = list[list.length - 1];
    if (last && last.t === minute) {
      last.high = Math.max(last.high, ltp);
      last.low = Math.min(last.low, ltp);
      last.close = ltp;
      if (minuteVolume !== null) last.volume = (last.volume ?? 0) + minuteVolume;
    } else if (!last || minute > last.t) {
      list.push({ t: minute, open: ltp, high: ltp, low: ltp, close: ltp, volume: minuteVolume });
      if (list.length > MAX_BARS) list.shift();
    }
    this.bars.set(key, list);
  }

  getBars(key: string, minutes = 1, upTo = Number.POSITIVE_INFINITY): Bar[] {
    const list = (this.bars.get(key) ?? []).filter((bar) => bar.t <= upTo);
    if (minutes === 1) return list;
    const grouped = new Map<number, Bar>();
    for (const bar of list) {
      const bucket = Math.floor(bar.t / (minutes * 60_000)) * minutes * 60_000;
      const existing = grouped.get(bucket);
      if (!existing) grouped.set(bucket, { ...bar, t: bucket });
      else {
        existing.high = Math.max(existing.high, bar.high);
        existing.low = Math.min(existing.low, bar.low);
        existing.close = bar.close;
        existing.volume = existing.volume === null && bar.volume === null ? null : (existing.volume ?? 0) + (bar.volume ?? 0);
      }
    }
    return [...grouped.values()];
  }

  state(key: string, now: number): IntradayState | null {
    const list = this.getBars(key, 1, now);
    if (list.length < 2) return null;
    const last = list[list.length - 1];
    const closeAgo = (minutes: number) => {
      const target = last.t - minutes * 60_000;
      for (let i = list.length - 1; i >= 0; i--) if (list[i].t <= target) return list[i].close;
      return null;
    };
    const pct = (from: number | null) => (from ? round(((last.close - from) / from) * 100) : null);
    const ret5 = pct(closeAgo(5));
    const ret10 = closeAgo(10);
    const prevVelocity = ret10 && closeAgo(5) ? (((closeAgo(5) as number) - ret10) / ret10) * 100 / 5 : null;
    const velocity = ret5 !== null ? ret5 / 5 : null;

    const recent30 = list.filter((bar) => bar.t > last.t - 30 * 60_000);
    const hi30 = Math.max(...recent30.map((bar) => bar.high));
    const lo30 = Math.min(...recent30.map((bar) => bar.low));

    const boxBars = list.slice(-(BOX_MINUTES + BOX_EXCLUDE_RECENT), -BOX_EXCLUDE_RECENT);
    let box: IntradayState["box"] = null;
    if (boxBars.length >= 15) {
      const high = Math.max(...boxBars.map((bar) => bar.high));
      const low = Math.min(...boxBars.map((bar) => bar.low));
      const rangePercent = ((high - low) / low) * 100;
      if (rangePercent <= BOX_MAX_RANGE_PCT) box = { high, low, minutes: boxBars.length, rangePercent: round(rangePercent) };
    }
    const margin = BREAK_MARGIN_PCT / 100;
    const boxBreak = box ? (last.close > box.high * (1 + margin) ? "UP" : last.close < box.low * (1 - margin) ? "DOWN" : null) : null;

    const boxVolumes = boxBars.map((bar) => bar.volume).filter((volume): volume is number => volume !== null);
    const recentVolumes = list.slice(-5).map((bar) => bar.volume).filter((volume): volume is number => volume !== null);
    const boxAvg = boxVolumes.length ? boxVolumes.reduce((a, b) => a + b, 0) / boxVolumes.length : 0;
    const volumeSurge = boxAvg > 0 && recentVolumes.length ? round(recentVolumes.reduce((a, b) => a + b, 0) / recentVolumes.length / boxAvg, 2) : null;

    const direction = (minutes: number) => {
      const from = closeAgo(minutes);
      if (!from) return null;
      const move = ((last.close - from) / from) * 100;
      const threshold = 0.03 * Math.sqrt(minutes); // scales with the window
      return move > threshold ? "UP" : move < -threshold ? "DOWN" : "FLAT";
    };

    return {
      asOf: new Date(last.t).toISOString(),
      bars: list.length,
      ret5m: ret5,
      ret15m: pct(closeAgo(15)),
      ret60m: pct(closeAgo(60)),
      velocityPctPerMin: velocity === null ? null : round(velocity, 4),
      accelerationPctPerMin2: velocity !== null && prevVelocity !== null ? round((velocity - prevVelocity) / 5, 5) : null,
      range30mPercent: recent30.length >= 10 ? round(((hi30 - lo30) / lo30) * 100) : null,
      box,
      consolidating: box !== null && boxBreak === null && recent30.length >= 20 && ((hi30 - lo30) / lo30) * 100 <= BOX_MAX_RANGE_PCT * 1.25,
      boxBreak,
      volumeSurge,
      timeframes: { "1m": direction(1), "3m": direction(3), "5m": direction(5), "15m": direction(15), "30m": direction(30), "60m": direction(60) },
    };
  }
}

/** Live store, fed by underlying ticks (server.ts). */
export const liveBarStore = new IntradayBarStore();
