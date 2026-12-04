import type { Bar } from "../types/futures.types.js";

/**
 * Candle helpers: conversion from stored candles, closed-bar filtering and session-aligned aggregation.
 * Strategies only ever see CLOSED bars - the still-forming bar would repaint every indicator.
 */

export type Timeframe = "15minute" | "1hour" | "4hour" | "day" | "week";

const MINUTE = 60_000;
export const TIMEFRAME_MS: Record<Timeframe, number> = {
  "15minute": 15 * MINUTE,
  "1hour": 60 * MINUTE,
  "4hour": 240 * MINUTE,
  day: 1440 * MINUTE,
  week: 7 * 1440 * MINUTE,
};

/** NSE cash/F&O session close, 15:30 IST = 10:00 UTC. An hourly bar never runs past it. */
const SESSION_CLOSE_UTC_MINUTES = 10 * 60;

interface StoredCandle {
  timestamp: Date;
  open: unknown;
  high: unknown;
  low: unknown;
  close: unknown;
  volume: unknown;
  openInterest?: unknown;
}

const toNum = (value: unknown): number => Number(value);

/** Stored candles (Decimal / BigInt) to bars, adjusted for splits / bonuses. `hasVolume` false (index spot) -> volume null, never 0. */
export function toBars(candles: StoredCandle[], hasVolume: boolean): Bar[] {
  const bars = candles
    .map((c) => ({
      time: c.timestamp.getTime(),
      open: toNum(c.open),
      high: toNum(c.high),
      low: toNum(c.low),
      close: toNum(c.close),
      volume: hasVolume ? toNum(c.volume) : null,
      oi: c.openInterest === null || c.openInterest === undefined ? null : toNum(c.openInterest),
    }))
    .filter((b) => [b.open, b.high, b.low, b.close].every((v) => Number.isFinite(v) && v > 0))
    .sort((a, b) => a.time - b.time);
  return adjustForCorporateActions(bars).bars;
}

/** Share-count ratios of NSE splits and bonuses (2 = 1:1 bonus or a 2-for-1 split, 1.5 = 1:2 bonus, ...). */
const ACTION_RATIOS = [1.5, 2, 2.5, 3, 4, 5, 10];
const RATIO_TOLERANCE = 0.03;

export interface CorporateAction {
  /** Time of the first bar on the new price basis. */
  time: number;
  /** Old price / new price (2 = prices halved). Below 1 for a reverse split. */
  ratio: number;
}

/**
 * Stored candles are NOT adjusted for corporate actions: after a 1:1 bonus the history shows a 50% "crash" overnight,
 * which every indicator, ATR stop, backtest and replay would read as real (TECHM, 30 Nov 2026). A gap whose size
 * matches a standard split / bonus ratio within 3% (so at least a third of the price) is treated as one, and every
 * earlier bar is put on the new basis (prices / ratio, volume x ratio). A genuine one-session move of that size in an
 * F&O stock is far rarer than a corporate action; a real crash that happened to land on an exact ratio would be
 * smoothed - the accepted trade-off. Pure.
 */
export function adjustForCorporateActions<T extends Bar>(bars: T[]): { bars: T[]; actions: CorporateAction[] } {
  const actions: Array<CorporateAction & { index: number }> = [];
  for (let i = 1; i < bars.length; i++) {
    const r = bars[i - 1].close / bars[i].open;
    const k = ACTION_RATIOS.find((x) => Math.abs(r / x - 1) <= RATIO_TOLERANCE || Math.abs(r * x - 1) <= RATIO_TOLERANCE);
    if (k) actions.push({ index: i, time: bars[i].time, ratio: r > 1 ? k : 1 / k });
  }
  if (!actions.length) return { bars, actions: [] };
  // Walk back from the newest bar: each action divides everything before it by its ratio.
  const out = bars.slice();
  let factor = 1;
  let next = actions.length - 1;
  for (let j = bars.length - 1; j >= 0; j--) {
    while (next >= 0 && actions[next].index > j) factor /= actions[next--].ratio;
    if (factor === 1) continue;
    const b = bars[j];
    out[j] = { ...b, open: b.open * factor, high: b.high * factor, low: b.low * factor, close: b.close * factor, volume: b.volume === null ? null : b.volume / factor };
  }
  return { bars: out, actions: actions.map(({ time, ratio }) => ({ time, ratio })) };
}

/**
 * When a bar of this timeframe that opened at `time` closes. Intraday bars are clipped at the 15:30 IST session close
 * (the 15:15 hourly bar closes at 15:30, not 16:15); daily/weekly bars close at the end of their period.
 */
export function barCloseTime(time: number, timeframe: Timeframe): number {
  const nominal = time + TIMEFRAME_MS[timeframe];
  if (timeframe === "day" || timeframe === "week") return nominal;
  const sessionClose = Math.floor(time / (1440 * MINUTE)) * 1440 * MINUTE + SESSION_CLOSE_UTC_MINUTES * MINUTE;
  return time < sessionClose ? Math.min(nominal, sessionClose) : nominal;
}

/** Bars whose period has ended by `now`. */
export function closedBars(bars: Bar[], timeframe: Timeframe, now: number): Bar[] {
  return bars.filter((b) => barCloseTime(b.time, timeframe) <= now);
}

/**
 * Session-aligned 4-hour bars from 1-hour bars: within each IST session, groups of four consecutive hourly bars
 * (09:15-13:15, 13:15-15:30). Never spans two sessions. A group is emitted only once all of its hourly bars exist
 * AND are closed (the last group of a session may hold fewer than four bars once the session has ended).
 */
export function aggregateTo4h(hourly: Bar[], now: number): Bar[] {
  const sessions = new Map<string, Bar[]>();
  for (const b of hourly) {
    const key = new Date(b.time + 5.5 * 3_600_000).toISOString().slice(0, 10);
    sessions.set(key, [...(sessions.get(key) ?? []), b]);
  }
  const out: Bar[] = [];
  for (const bars of sessions.values()) {
    bars.sort((a, b) => a.time - b.time);
    // The session has ended once its last hourly bar is the one clipped at 15:30 IST and that bar has closed.
    const lastBar = bars[bars.length - 1];
    const lastClose = barCloseTime(lastBar.time, "1hour");
    const sessionEnded = lastClose < lastBar.time + TIMEFRAME_MS["1hour"] && lastClose <= now;
    for (let i = 0; i < bars.length; i += 4) {
      const group = bars.slice(i, i + 4);
      const complete = group.length === 4 || sessionEnded;
      if (!complete || barCloseTime(group[group.length - 1].time, "1hour") > now) continue;
      const volumes = group.map((g) => g.volume);
      out.push({
        time: group[0].time,
        open: group[0].open,
        high: Math.max(...group.map((g) => g.high)),
        low: Math.min(...group.map((g) => g.low)),
        close: group[group.length - 1].close,
        volume: volumes.every((v) => v !== null) ? (volumes as number[]).reduce((s, v) => s + v, 0) : null,
      });
    }
  }
  return out.sort((a, b) => a.time - b.time);
}
