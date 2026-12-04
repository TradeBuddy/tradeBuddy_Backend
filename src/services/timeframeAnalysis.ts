import { computeTrendComponents, directionalState } from "./marketState.service.js";
import { findNearestLevels } from "./technicalContext.service.js";
import { latestSignal, SIGNAL_STRATEGIES, type SignalSide, type SignalStrategyId } from "./candleSignals.js";
import { REGULAR_SESSION, isTradingDay, sessionFor } from "./exchangeCalendar.js";
import { intervalLabel, TIMEFRAME_MINUTES, type Timeframe, type TimeframeProfile } from "./traderProfile.js";

/**
 * Multi-timeframe analysis (pure): each timeframe read on its own CLOSED
 * candles, then a BUY / WATCH / AVOID decision from the three roles of a
 * trader type's profile (traderProfile.ts TIMEFRAME_PROFILES).
 *
 *  - A bar counts once its session-aware close time has passed - a
 *    developing bar never confirms anything; it can only be reported as
 *    "forming" (provisional).
 *  - Data is checked before it's read: duplicates, out-of-order rows,
 *    broken OHLC, gaps inside sessions, a stale feed and too little history
 *    each downgrade or suppress the timeframe - nothing is filled in.
 *  - Indicators come from the daily engine (computeTrendComponents /
 *    directionalState thresholds, pivot levels) and the TradingView-default
 *    signal strategies, run unchanged on each timeframe's bars.
 *  - Hard gates (data, invalidation, primary trend against) decide before
 *    any score; the score only ranks setups that passed them and is an
 *    alignment measure, never a probability.
 */

export interface TfBar {
  timestamp: Date;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number | null;
  /** 4h only: the 1h candles it was built from vs the session's count for that block. */
  parts?: { have: number; expected: number };
}

const MINUTE = 60_000;
const DAY_MS = 86_400_000;
const IST_OFFSET = 330 * MINUTE;
const SESSION_MINUTES = REGULAR_SESSION.close - REGULAR_SESSION.open;
/** computeTrendComponents' own minimum for a trend score (MIN_TREND_BARS). */
export const MIN_ANALYSIS_BARS = 50;
/** Bars read per timeframe: SMA200 needs 200; more only slows the read. */
const ANALYSIS_WINDOW = 400;
const LEVEL_WINDOW = 60;
const BREAKOUT_LOOKBACK = 20;

const istDate = (ms: number) => new Date(ms + IST_OFFSET).toISOString().slice(0, 10);
const istMidnight = (date: string) => Date.parse(`${date}T00:00:00+05:30`);
const minuteOfDay = (ms: number) => Math.floor((((ms + IST_OFFSET) % DAY_MS) + DAY_MS) % DAY_MS / MINUTE);
/** A bar on a day the calendar calls a holiday still has a session - read it as a regular one. */
const sessionOn = (date: string) => sessionFor(date) ?? REGULAR_SESSION;
const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;

// ---- candle timing ------------------------------------------------------------

/**
 * When a bar that started at `start` is final: intraday bars end at the bar length or the session close, whichever
 * is first (the 15:15 hourly bar ends 15:30); a daily bar at its session close; a weekly bar at Friday's close; a
 * monthly bar when the month ends.
 */
export function barCloseTime(tf: Timeframe, start: number): number {
  const date = istDate(start);
  const sessionClose = istMidnight(date) + sessionOn(date).close * MINUTE;
  switch (tf) {
    case "day":
      return sessionClose;
    case "week": {
      const d = new Date(`${date}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + ((5 - d.getUTCDay() + 7) % 7));
      return istMidnight(d.toISOString().slice(0, 10)) + REGULAR_SESSION.close * MINUTE;
    }
    case "month": {
      const [year, month] = date.split("-").map(Number);
      return istMidnight(new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10));
    }
    default:
      return Math.min(start + TIMEFRAME_MINUTES[tf] * MINUTE, sessionClose);
  }
}

/** When the 4h session block holding the 1h bar that starts at `hourStart` closes (13:15, or the session close). */
export function fourHourBlockClose(hourStart: number): number {
  const date = istDate(hourStart);
  const session = sessionOn(date);
  const blockStart = session.open + Math.floor((minuteOfDay(hourStart) - session.open) / 240) * 240;
  return istMidnight(date) + Math.min(blockStart + 240, session.close) * MINUTE;
}

/** Minutes the exchange was open between two instants - what "stale" is measured in, so nights and holidays don't count. */
export function tradingMinutesBetween(from: number, to: number): number {
  if (!(to > from)) return 0;
  let total = 0;
  let day = istDate(from);
  for (let i = 0; i < 800; i++) {
    const midnight = istMidnight(day);
    if (midnight > to) break;
    const session = sessionFor(day);
    if (session) {
      const open = midnight + session.open * MINUTE;
      const close = midnight + session.close * MINUTE;
      total += Math.max(0, Math.min(close, to) - Math.max(open, from)) / MINUTE;
    }
    day = istDate(midnight + DAY_MS);
  }
  return Math.round(total);
}

/** Trading minutes past a bar's close after which the next bar should have closed too - beyond it the feed is behind. */
function staleAfter(tf: Timeframe): number {
  switch (tf) {
    case "day":
      return SESSION_MINUTES + 15;
    case "week":
      return 6 * SESSION_MINUTES;
    case "month":
      return 24 * SESSION_MINUTES;
    default:
      return Math.max(2 * TIMEFRAME_MINUTES[tf], 5) + 2;
  }
}

// ---- data integrity -------------------------------------------------------------

/** Ascending, one bar per timestamp, valid OHLC - with a count of what had to be dropped or reordered. */
export function sanitizeBars(raw: TfBar[]): { bars: TfBar[]; duplicates: number; outOfOrder: number; invalid: number } {
  let outOfOrder = 0;
  for (let i = 1; i < raw.length; i++) if (raw[i].timestamp.getTime() < raw[i - 1].timestamp.getTime()) outOfOrder++;
  const byTime = new Map<number, TfBar>();
  let invalid = 0;
  for (const bar of raw) {
    const ok = [bar.open, bar.high, bar.low, bar.close].every((v) => Number.isFinite(v) && v > 0) && bar.high >= bar.low && bar.high >= Math.max(bar.open, bar.close) - 1e-9 && bar.low <= Math.min(bar.open, bar.close) + 1e-9;
    if (!ok) {
      invalid++;
      continue;
    }
    byTime.set(bar.timestamp.getTime(), bar);
  }
  const bars = [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([, bar]) => bar);
  return { bars, duplicates: raw.length - invalid - bars.length, outOfOrder, invalid };
}

/**
 * 4h bars from 1h bars, in session blocks from the open (09:15-13:15, 13:15-15:30 - TradingView's NSE split). A
 * block is built only from the hours actually stored and says how many it should have had; `misaligned` counts
 * hourly bars that don't start on the session's hour grid (no block can be built honestly from those).
 */
export function aggregateFourHour(hourly: TfBar[]): { bars: TfBar[]; misaligned: number } {
  const blocks = new Map<number, TfBar[]>();
  let misaligned = 0;
  for (const bar of hourly) {
    const ms = bar.timestamp.getTime();
    const date = istDate(ms);
    const session = sessionOn(date);
    const offset = minuteOfDay(ms) - session.open;
    if (offset < 0 || offset % 60 !== 0 || minuteOfDay(ms) >= session.close) {
      misaligned++;
      continue;
    }
    const start = istMidnight(date) + (session.open + Math.floor(offset / 240) * 240) * MINUTE;
    const list = blocks.get(start) ?? [];
    list.push(bar);
    blocks.set(start, list);
  }
  const bars = [...blocks.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([start, list]) => {
      const date = istDate(start);
      const end = Math.min(start + 240 * MINUTE, istMidnight(date) + sessionOn(date).close * MINUTE);
      const volumes = list.map((bar) => bar.volume);
      return {
        timestamp: new Date(start),
        open: list[0].open,
        high: Math.max(...list.map((bar) => bar.high)),
        low: Math.min(...list.map((bar) => bar.low)),
        close: list[list.length - 1].close,
        volume: volumes.every((v) => typeof v === "number") ? (volumes as number[]).reduce((a, b) => a + b, 0) : null,
        parts: { have: list.length, expected: Math.ceil((end - start) / (60 * MINUTE)) },
      };
    });
  return { bars, misaligned };
}

/** Bars missing between consecutive closed bars (inside sessions, and whole sessions for daily bars). Weekly/monthly aren't checked. */
function countMissing(tf: Timeframe, bars: TfBar[]): { missing: number; expected: number } {
  if (tf === "week" || tf === "month" || bars.length < 2) return { missing: 0, expected: bars.length };
  let missing = 0;
  if (tf === "4hour") {
    for (const bar of bars) if (bar.parts) missing += (bar.parts.expected - bar.parts.have) / bar.parts.expected;
    return { missing, expected: bars.length };
  }
  for (let i = 1; i < bars.length; i++) {
    const [a, b] = [bars[i - 1].timestamp.getTime(), bars[i].timestamp.getTime()];
    const [da, db] = [istDate(a), istDate(b)];
    if (tf === "day") {
      for (let d = istDate(istMidnight(da) + DAY_MS); d < db; d = istDate(istMidnight(d) + DAY_MS)) if (isTradingDay(d)) missing++;
      continue;
    }
    const step = TIMEFRAME_MINUTES[tf] * MINUTE;
    if (da === db) missing += Math.max(0, Math.round((b - a) / step) - 1);
    else missing += Math.max(0, Math.floor((minuteOfDay(b) - sessionOn(db).open) / TIMEFRAME_MINUTES[tf]));
  }
  return { missing, expected: bars.length + missing };
}

// ---- one timeframe ------------------------------------------------------------------

export type TrendDirection = "UP" | "DOWN" | "SIDEWAYS";
export type DataStatus = "OK" | "DEGRADED" | "STALE" | "GAPS" | "INSUFFICIENT" | "MISSING" | "UNAVAILABLE";

export interface TimeframeSignalRead {
  strategy: SignalStrategyId;
  strategyLabel: string;
  /** The strategy's position on closed bars; null = it hasn't fired on this history. */
  side: SignalSide | null;
  /** Start of the closed bar it fired on. */
  since: string | null;
  price: number | null;
  /** Distinct closed bars it has held (1 = fired on the last closed bar). A re-scan of the same bar doesn't add one. */
  heldBars: number | null;
  reason: string | null;
  /** The developing bar (with the live price) points the other way - provisional until that bar closes. */
  forming: SignalSide | null;
}

export interface TimeframeAnalysis {
  timeframe: Timeframe;
  /** "4h", "1D". */
  label: string;
  /** Start of the last completed bar, and when it closed. */
  lastClosedAt: string | null;
  lastClosedEndsAt: string | null;
  closedBars: number;
  lastClose: number | null;
  trend: TrendDirection | null;
  strength: "STRONG" | "MODERATE" | "WEAK" | null;
  trendScore: number | null;
  adx: number | null;
  momentum: "RISING" | "FADING" | "MIXED" | null;
  structure: "BREAKOUT_UP" | "BREAKDOWN" | "FAILED_BREAKOUT_UP" | "FAILED_BREAKDOWN" | "PULLBACK_UP" | "PULLBACK_DOWN" | "TRENDING" | "RANGE" | null;
  support: number | null;
  resistance: number | null;
  /** ATR(14) now vs its own recent median on this timeframe. */
  volatility: "LOW" | "NORMAL" | "HIGH" | null;
  atrPercent: number | null;
  /** Last closed bar's volume vs the 20 before it; null without volume (indices). */
  volume: "UNUSUAL" | "NORMAL" | null;
  signal: TimeframeSignalRead | null;
  quality: {
    status: DataStatus;
    /** OK / DEGRADED can be read; anything else can't confirm or reject anything. */
    usable: boolean;
    issues: string[];
    /** Trading minutes since the last closed bar ended. */
    ageMinutes: number | null;
    /** A developing bar exists - anything said about it is provisional. */
    developing: boolean;
  };
  reasons: string[];
}

export interface AnalyzeOptions {
  now: number;
  /** The entry trigger - only the entry role needs one. */
  signalStrategy?: SignalStrategyId;
  /** Live price, folded into the developing bar to say whether a flip is forming. */
  livePrice?: number | null;
}

const fmt = (value: number) => (value >= 1000 ? Math.round(value).toLocaleString("en-IN") : String(round(value)));

function atrSeries(bars: TfBar[], n = 14): number[] {
  const out: number[] = [];
  let atr: number | null = null;
  for (let i = 1; i < bars.length; i++) {
    const { high, low } = bars[i];
    const prev = bars[i - 1].close;
    const tr = Math.max(high - low, Math.abs(high - prev), Math.abs(low - prev));
    atr = atr === null ? tr : (atr * (n - 1) + tr) / n;
    if (i >= n) out.push((atr / bars[i].close) * 100);
  }
  return out;
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
};

/**
 * One timeframe from its stored source candles (1h candles for "4hour"): the data checks, then trend, momentum,
 * structure, levels, volatility, volume and the entry trigger - all on closed bars only.
 */
export function analyzeTimeframe(tf: Timeframe, source: TfBar[], options: AnalyzeOptions): TimeframeAnalysis {
  const label = intervalLabel(tf);
  // The issue that sets the status comes first (it's what a summary quotes); clean-up notes follow.
  const issues: string[] = [];
  const integrity: string[] = [];
  const clean = sanitizeBars(source);
  if (clean.duplicates) integrity.push(`${clean.duplicates} duplicate candle${clean.duplicates === 1 ? "" : "s"} dropped`);
  if (clean.outOfOrder) integrity.push(`${clean.outOfOrder} out-of-order candle${clean.outOfOrder === 1 ? "" : "s"} re-sorted`);
  if (clean.invalid) integrity.push(`${clean.invalid} candle${clean.invalid === 1 ? "" : "s"} with impossible prices dropped`);

  let bars = clean.bars;
  let unavailable: string | null = null;
  if (tf === "4hour") {
    const built = aggregateFourHour(bars);
    bars = built.bars;
    if (built.misaligned) unavailable = `${built.misaligned} 1h candle${built.misaligned === 1 ? "" : "s"} off the 09:15 session grid - 4h bars can't be built safely`;
  }

  const closed = bars.filter((bar) => barCloseTime(tf, bar.timestamp.getTime()) <= options.now).slice(-ANALYSIS_WINDOW);
  const developingBar = bars.length && barCloseTime(tf, bars[bars.length - 1].timestamp.getTime()) > options.now ? bars[bars.length - 1] : null;
  const last = closed.at(-1) ?? null;
  const lastEnd = last ? barCloseTime(tf, last.timestamp.getTime()) : null;
  const ageMinutes = lastEnd === null ? null : tradingMinutesBetween(lastEnd, options.now);

  let status: DataStatus = "OK";
  if (unavailable) {
    status = "UNAVAILABLE";
    issues.push(unavailable);
  } else if (!last) {
    status = "MISSING";
    issues.push(`No closed ${label} candles stored`);
  } else if (ageMinutes !== null && ageMinutes > staleAfter(tf)) {
    status = "STALE";
    issues.push(`Last closed ${label} candle ended ${ageMinutes} trading minutes ago - the feed is behind`);
  } else if (closed.length < MIN_ANALYSIS_BARS) {
    status = "INSUFFICIENT";
    issues.push(`${closed.length} closed ${label} candles - needs ${MIN_ANALYSIS_BARS} for a trend read`);
  } else if (tf === "4hour" && last.parts && last.parts.have < last.parts.expected) {
    status = "GAPS";
    issues.push(`Latest 4h bar has ${last.parts.have} of its ${last.parts.expected} 1h candles`);
  } else {
    const { missing, expected } = countMissing(tf, closed.slice(-120));
    const ratio = expected ? missing / expected : 0;
    if (ratio > 0.1) {
      status = "GAPS";
      issues.push(`${Math.round(missing)} of ${expected} recent ${label} candles missing`);
    } else if (ratio > 0.02 || clean.duplicates || clean.outOfOrder || clean.invalid) {
      status = "DEGRADED";
      if (missing) issues.push(`${Math.round(missing)} recent ${label} candle${Math.round(missing) === 1 ? "" : "s"} missing`);
    }
  }
  issues.push(...integrity);
  const usable = status === "OK" || status === "DEGRADED";

  const base: TimeframeAnalysis = {
    timeframe: tf,
    label,
    lastClosedAt: last ? last.timestamp.toISOString() : null,
    lastClosedEndsAt: lastEnd === null ? null : new Date(lastEnd).toISOString(),
    closedBars: closed.length,
    lastClose: last?.close ?? null,
    trend: null,
    strength: null,
    trendScore: null,
    adx: null,
    momentum: null,
    structure: null,
    support: null,
    resistance: null,
    volatility: null,
    atrPercent: null,
    volume: null,
    signal: null,
    quality: { status, usable, issues, ageMinutes, developing: developingBar !== null },
    reasons: [],
  };
  if (!usable || !last) return base;

  const trend = computeTrendComponents(closed);
  const state = directionalState(trend);
  const direction: TrendDirection = state === null ? "SIDEWAYS" : state.endsWith("BULL") ? "UP" : "DOWN";
  const strength = state === null ? null : state.startsWith("STRONG_") ? "STRONG" : state === "BULL" || state === "BEAR" ? "MODERATE" : "WEAK";
  const momentum =
    trend.macdHistogram === null || trend.rsi14 === null ? null : trend.macdHistogram > 0 && trend.rsi14 > 50 ? "RISING" : trend.macdHistogram < 0 && trend.rsi14 < 50 ? "FADING" : "MIXED";

  const prior = closed.slice(-(BREAKOUT_LOOKBACK + 1), -1);
  const before = closed.slice(-(BREAKOUT_LOOKBACK + 2), -2);
  const prev = closed.at(-2);
  const high = (list: TfBar[]) => Math.max(...list.map((bar) => bar.high));
  const low = (list: TfBar[]) => Math.min(...list.map((bar) => bar.low));
  let structure: TimeframeAnalysis["structure"] = direction === "SIDEWAYS" ? "RANGE" : "TRENDING";
  if (last.close > high(prior)) structure = "BREAKOUT_UP";
  else if (last.close < low(prior)) structure = "BREAKDOWN";
  else if (prev && before.length && prev.close > high(before) && last.close < high(before)) structure = "FAILED_BREAKOUT_UP";
  else if (prev && before.length && prev.close < low(before) && last.close > low(before)) structure = "FAILED_BREAKDOWN";
  else if (direction === "UP" && trend.ema20 !== null && last.close < trend.ema20) structure = "PULLBACK_UP";
  else if (direction === "DOWN" && trend.ema20 !== null && last.close > trend.ema20) structure = "PULLBACK_DOWN";

  const { support, resistance } = findNearestLevels(closed.slice(-LEVEL_WINDOW), last.close);
  const atr = atrSeries(closed.slice(-120));
  const atrNow = atr.at(-1) ?? null;
  const atrMedian = median(atr);
  const volatility = atrNow === null || atrMedian === null || atrMedian <= 0 ? null : atrNow / atrMedian >= 1.5 ? "HIGH" : atrNow / atrMedian <= 0.67 ? "LOW" : "NORMAL";
  const recent = closed.slice(-21);
  const hasVolume = recent.length === 21 && recent.every((bar) => typeof bar.volume === "number" && bar.volume > 0);
  const avgVolume = hasVolume ? recent.slice(0, 20).reduce((sum, bar) => sum + (bar.volume as number), 0) / 20 : 0;
  const volume = hasVolume ? ((last.volume as number) >= 2 * avgVolume ? "UNUSUAL" : "NORMAL") : null;

  let signal: TimeframeSignalRead | null = null;
  if (options.signalStrategy) {
    const strategy = options.signalStrategy;
    const fired = latestSignal(closed, strategy);
    const live = options.livePrice && options.livePrice > 0 ? options.livePrice : null;
    const liveBar: TfBar | null = live === null ? null : developingBar ? { ...developingBar, close: live, high: Math.max(developingBar.high, live), low: Math.min(developingBar.low, live) } : null;
    const withLive = liveBar ? latestSignal([...closed, liveBar], strategy) : null;
    signal = {
      strategy,
      strategyLabel: SIGNAL_STRATEGIES[strategy].label,
      side: fired?.side ?? null,
      since: fired ? closed[fired.index].timestamp.toISOString() : null,
      price: fired?.price ?? null,
      heldBars: fired ? closed.length - fired.index : null,
      reason: fired ? SIGNAL_STRATEGIES[strategy].reason[fired.side] : null,
      forming: withLive && withLive.side !== fired?.side ? withLive.side : null,
    };
  }

  const reasons: string[] = [];
  const word = direction === "SIDEWAYS" ? "no clear trend" : `trend ${direction === "UP" ? "up" : "down"} (${strength?.toLowerCase()})`;
  reasons.push(`${label}: ${word} - trend score ${trend.trendScore ?? "n/a"}${trend.adx !== null ? `, ADX ${trend.adx}` : ""}`);
  const strongest = [...trend.components].sort((a, b) => Math.abs(b.score) - Math.abs(a.score)).slice(0, 2);
  if (strongest.length) reasons.push(`${label} strongest reads: ${strongest.map((c) => `${c.name.replace("10-day", "10-bar")} ${c.score > 0 ? "+" : ""}${c.score}`).join(", ")}`);
  const structureText: Record<NonNullable<TimeframeAnalysis["structure"]>, string> = {
    BREAKOUT_UP: `closed above its ${BREAKOUT_LOOKBACK}-bar high`,
    BREAKDOWN: `closed below its ${BREAKOUT_LOOKBACK}-bar low`,
    FAILED_BREAKOUT_UP: "breakout above the range failed - closed back inside",
    FAILED_BREAKDOWN: "breakdown below the range failed - closed back inside",
    PULLBACK_UP: "pulling back below EMA20 inside an uptrend",
    PULLBACK_DOWN: "bouncing above EMA20 inside a downtrend",
    TRENDING: "trending, no pullback",
    RANGE: "inside its range",
  };
  reasons.push(`${label} structure: ${structureText[structure]}`);
  if (volume === "UNUSUAL") reasons.push(`${label} volume on the last closed bar is over twice its 20-bar average`);

  return {
    ...base,
    trend: direction,
    strength,
    trendScore: trend.trendScore,
    adx: trend.adx,
    momentum,
    structure,
    support,
    resistance,
    volatility,
    atrPercent: atrNow === null ? null : round(atrNow),
    volume,
    signal,
    reasons,
  };
}

// ---- the decision ---------------------------------------------------------------------

export type TradeDirection = "UP" | "DOWN";
export type TimeframeVerdict = "BUY" | "WATCH" | "AVOID";
export type DecisionGate = "DATA" | "INVALIDATED" | "PRIMARY_TREND" | "NO_TREND" | "CONFIRMATION" | "ENTRY" | "ENGINE";

export interface TimeframeRoles {
  primary: TimeframeAnalysis;
  confirmation: TimeframeAnalysis;
  entry: TimeframeAnalysis;
}

export interface TimeframeDecision {
  /** The direction being judged - a bullish setup / buying the underlying is UP. */
  want: TradeDirection;
  verdict: TimeframeVerdict;
  /** The first rule that stopped a BUY; null for BUY. */
  gate: DecisionGate | null;
  /**
   * TEMPORARY: entry timing or a confirmation still pending - the trend view is intact. BIAS: the horizon's trend is
   * the other way. HARD: data or invalidation - nothing can be concluded until it clears.
   */
  restriction: "TEMPORARY" | "BIAS" | "HARD" | null;
  /** The primary timeframe's direction - the horizon's bias, separate from whether to enter now. */
  bias: "BULLISH" | "BEARISH" | "NEUTRAL" | "UNKNOWN";
  alignment: "ALIGNED" | "PARTIAL" | "CONFLICT" | "UNKNOWN";
  /** 0-100 weighted agreement of the three timeframes - a ranking, not a probability. */
  score: number;
  /** Why it is BUY / WATCH / AVOID, in one sentence. */
  summary: string;
  supporting: string[];
  conflicting: string[];
  /** What would turn a WATCH / AVOID into a BUY. */
  confirmWhen: string[];
  /** What would end the setup. */
  invalidateWhen: string[];
  /** Something said here rests on a developing bar. */
  provisional: boolean;
}

const STRENGTH_SCORE = { STRONG: 1, MODERATE: 0.8, WEAK: 0.6 } as const;
const up = (d: TradeDirection) => (d === "UP" ? "up" : "down");
const opposite = (d: TradeDirection): TradeDirection => (d === "UP" ? "DOWN" : "UP");

function trendScoreFor(a: TimeframeAnalysis, want: TradeDirection, role: "primary" | "confirmation"): number {
  if (!a.quality.usable || !a.trend) return 0;
  if (a.trend === want) return STRENGTH_SCORE[a.strength ?? "WEAK"];
  if (a.trend === "SIDEWAYS") return role === "primary" ? 0.3 : 0.4;
  return a.strength === "WEAK" ? 0.15 : 0;
}

function entryScoreFor(a: TimeframeAnalysis, side: SignalSide, need: number): number {
  const signal = a.signal;
  if (!a.quality.usable || !signal?.side) return 0.2;
  if (signal.side === side) return (signal.heldBars ?? 0) >= need ? 1 : 0.6;
  return signal.forming === side ? 0.5 : 0.1;
}

/**
 * BUY / WATCH / AVOID for one direction under one profile. Gates run in order - data, invalidation, the primary
 * trend, a trendless primary, the confirmation timeframe, the entry trigger - and the first that fails decides; a
 * high score never outranks a failed gate. A lower timeframe can only delay an entry, never flip the primary view.
 */
export function decideTimeframes(profile: TimeframeProfile, roles: TimeframeRoles, want: TradeDirection): TimeframeDecision {
  const { primary, confirmation, entry } = roles;
  const side: SignalSide = want === "UP" ? "BUY" : "SELL";
  const supporting: string[] = [];
  const conflicting: string[] = [];
  const confirmWhen: string[] = [];
  const invalidateWhen: string[] = [];
  let provisional = false;

  const w = profile.weights;
  const totalWeight = w.primary + w.confirmation + w.entry || 1;
  const degraded = [primary, confirmation, entry].filter((a) => a.quality.status === "DEGRADED").length;
  const score = Math.max(
    0,
    Math.round((100 * (w.primary * trendScoreFor(primary, want, "primary") + w.confirmation * trendScoreFor(confirmation, want, "confirmation") + w.entry * entryScoreFor(entry, side, profile.entryConfirmBars))) / totalWeight) - 10 * degraded
  );
  const bias = !primary.quality.usable || !primary.trend ? "UNKNOWN" : primary.trend === "UP" ? "BULLISH" : primary.trend === "DOWN" ? "BEARISH" : "NEUTRAL";
  const entryLeans = entry.signal?.side ? (entry.signal.side === "BUY" ? "UP" : "DOWN") : entry.trend;
  const alignment =
    !primary.trend || !confirmation.trend
      ? "UNKNOWN"
      : primary.trend !== "SIDEWAYS" && confirmation.trend === opposite(primary.trend)
        ? "CONFLICT"
        : primary.trend !== "SIDEWAYS" && confirmation.trend === primary.trend && entryLeans === primary.trend
          ? "ALIGNED"
          : "PARTIAL";

  // Where the setup ends: the primary timeframe's nearest level on the far side.
  const level = want === "UP" ? primary.support ?? entry.support : primary.resistance ?? entry.resistance;
  if (level !== null) invalidateWhen.push(`A closed ${primary.label} bar ${want === "UP" ? "below" : "above"} ${fmt(level)} (nearest ${primary.label} ${want === "UP" ? "support" : "resistance"})`);
  invalidateWhen.push(`The ${primary.label} trend turning ${up(opposite(want))}`);

  for (const a of [primary, confirmation, entry]) if (a.quality.status === "DEGRADED") conflicting.push(`${a.label} data: ${a.quality.issues.join("; ")}`);
  if (entry.signal?.forming) {
    provisional = true;
    conflicting.push(`The ${entry.label} bar forming now points ${entry.signal.forming} - provisional until it closes`);
  }

  const result = (verdict: TimeframeVerdict, gate: DecisionGate | null, restriction: TimeframeDecision["restriction"], summary: string): TimeframeDecision => ({
    want,
    verdict,
    gate,
    restriction,
    bias,
    alignment,
    score,
    summary,
    supporting,
    conflicting,
    confirmWhen,
    invalidateWhen,
    provisional,
  });

  // 1. Data the decision can't stand without.
  const badData = [
    ["primary", primary],
    ["entry", entry],
  ].filter(([, a]) => !(a as TimeframeAnalysis).quality.usable) as Array<[string, TimeframeAnalysis]>;
  if (badData.length) {
    for (const [, a] of badData) confirmWhen.push(`Usable ${a.label} candles (${a.quality.issues[0] ?? a.quality.status.toLowerCase()})`);
    const [role, a] = badData[0];
    return result("AVOID", "DATA", "HARD", `No recommendation: ${role} ${a.label} data is ${a.quality.status.toLowerCase()} - ${a.quality.issues[0] ?? "not readable"}`);
  }

  if (primary.trend === want) supporting.push(...primary.reasons.slice(0, 2));

  // 2. The horizon's trend the other way - a bias, not a timing issue.
  if (primary.trend === opposite(want)) {
    conflicting.push(...primary.reasons.slice(0, 2));
    confirmWhen.push(`The ${primary.label} trend turning ${up(want)}`);
    return result(
      "AVOID",
      "PRIMARY_TREND",
      "BIAS",
      `Your primary ${primary.label} trend is ${up(primary.trend)} (${primary.strength?.toLowerCase()}) - a ${want === "UP" ? "bullish" : "bearish"} entry goes against your horizon. Not a forecast that price will ${want === "UP" ? "fall" : "rise"}.`
    );
  }

  // 3. The setup already broken: the primary bar closed past its range on the wrong side.
  if (primary.structure === (want === "UP" ? "BREAKDOWN" : "BREAKOUT_UP")) {
    const reclaim = want === "UP" ? primary.resistance : primary.support;
    if (reclaim !== null) confirmWhen.push(`A closed ${primary.label} bar back ${want === "UP" ? "above" : "below"} ${fmt(reclaim)}`);
    return result("AVOID", "INVALIDATED", "HARD", `Invalidated: the ${primary.label} closed ${want === "UP" ? "below its" : "above its"} ${BREAKOUT_LOOKBACK}-bar ${want === "UP" ? "low" : "high"} - the ${want === "UP" ? "bullish" : "bearish"} case is off until it recovers`);
  }
  if (primary.structure === (want === "UP" ? "FAILED_BREAKOUT_UP" : "FAILED_BREAKDOWN")) conflicting.push(`${primary.label} ${want === "UP" ? "breakout" : "breakdown"} just failed - closed back inside the range`);

  // 4. No primary trend to trade with.
  if (primary.trend === "SIDEWAYS") {
    confirmWhen.push(`The ${primary.label} trend turning ${up(want)} (trend score past ${want === "UP" ? "+" : "-"}0.12 with ADX 18+)`);
    return result("WATCH", "NO_TREND", "TEMPORARY", `No clear ${primary.label} trend yet - waiting for one before a ${want === "UP" ? "bullish" : "bearish"} entry`);
  }

  // 5. The confirmation timeframe.
  if (!confirmation.quality.usable) {
    confirmWhen.push(`Usable ${confirmation.label} candles (${confirmation.quality.issues[0] ?? confirmation.quality.status.toLowerCase()})`);
    return result("WATCH", "DATA", "TEMPORARY", `${confirmation.label} confirmation unavailable - ${confirmation.quality.issues[0] ?? confirmation.quality.status.toLowerCase()}`);
  }
  if (confirmation.trend === opposite(want)) {
    const blocks = profile.confirmationConflict === "BLOCK" || confirmation.strength === "STRONG";
    conflicting.push(`${confirmation.label} trend is ${up(confirmation.trend)} (${confirmation.strength?.toLowerCase()}) against the ${primary.label} trend`);
    if (blocks) {
      confirmWhen.push(`The ${confirmation.label} trend turning ${up(want)} or flattening`);
      return result("WATCH", "CONFIRMATION", "TEMPORARY", `The ${confirmation.label} trend is ${up(confirmation.trend)} - it challenges the ${primary.label} trend, so no new entry yet`);
    }
  } else if (confirmation.trend === want) {
    supporting.push(`${confirmation.label} confirms: trend ${up(want)} (${confirmation.strength?.toLowerCase()})`);
  } else {
    conflicting.push(`${confirmation.label} has no clear trend - weaker confirmation`);
  }
  if (confirmation.momentum === (want === "UP" ? "FADING" : "RISING")) conflicting.push(`${confirmation.label} momentum is turning ${up(opposite(want))}`);
  if (entry.trend === opposite(want)) conflicting.push(`${entry.label} is pulling back - a lower timeframe doesn't reverse the ${primary.label} trend`);
  if (primary.volatility === "HIGH") conflicting.push(`${primary.label} volatility is high - wider swings against the position`);

  // 6. The entry trigger, on closed entry bars.
  const signal = entry.signal;
  const name = signal ? `${entry.label} ${signal.strategyLabel}` : `${entry.label} trigger`;
  if (!signal?.side) {
    confirmWhen.push(`A closed ${entry.label} bar with ${signal?.strategyLabel ?? "the trigger"} turning ${side}`);
    return result("WATCH", "ENTRY", "TEMPORARY", `No ${name} signal on this history yet - waiting for an entry trigger`);
  }
  if (signal.side !== side) {
    confirmWhen.push(`A closed ${entry.label} bar with ${signal.strategyLabel} turning ${side}${signal.forming === side ? " - the bar forming now is turning; it counts once it closes" : ""}`);
    return result("WATCH", "ENTRY", "TEMPORARY", `Trend fits, entry not confirmed: the ${name} is still ${signal.side} - waiting for it to turn ${side} on a closed bar`);
  }
  const held = signal.heldBars ?? 0;
  if (held < profile.entryConfirmBars) {
    const more = profile.entryConfirmBars - held;
    confirmWhen.push(`${more} more closed ${entry.label} bar${more === 1 ? "" : "s"} with the ${signal.strategyLabel} holding ${side}`);
    return result("WATCH", "ENTRY", "TEMPORARY", `Entry trigger fired on the ${name} - needs ${profile.entryConfirmBars} closed bars holding it, has ${held}`);
  }
  supporting.push(`${name} ${side} since a closed bar ${held === 1 ? "just now" : `${held} bars ago`}${signal.reason ? ` (${signal.reason})` : ""}`);
  if (entry.volume === "UNUSUAL") supporting.push(`Unusual ${entry.label} volume on the last closed bar`);

  return result("BUY", null, null, `${primary.label} trend ${up(want)}, ${confirmation.trend === want ? `${confirmation.label} confirms` : `${confirmation.label} not against it`}, ${name} entry confirmed on closed bars`);
}
