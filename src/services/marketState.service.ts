import type { StrategyType } from "../models/strategy.model.js";
import { detectGapAndGo, type GapAndGo } from "./swingRules.js";
import type { IndiaVixDetailsDto, MarketCondition } from "../models/marketRegime.model.js";
import type { IntradayState } from "./intradayBars.service.js";
import type { ReasonCode } from "./reasonCodes.js";

/**
 * Market-state engine (rulebook §§4-24): regime, direction, volatility and
 * range/breakout structure from MULTIPLE components - never one indicator.
 * Everything here is pure; technicalContext.service supplies the daily
 * history and strategy.service the live context.
 *
 * The regime decides which strategies are even CANDIDATES (§25). Whether a
 * candidate is tradable is decided later, by its own hard gates.
 */

export interface OhlcPoint {
  /** Session open - optional; the gap-and-go read needs it. */
  open?: number | null;
  high: number;
  low: number;
  close: number;
  /** Session volume; absent/0 for indices. */
  volume?: number | null;
}

export interface TrendComponents {
  bars: number;
  sma20: number | null;
  sma50: number | null;
  sma200: number | null;
  ema20: number | null;
  ema50: number | null;
  adx: number | null;
  plusDi: number | null;
  minusDi: number | null;
  rsi14: number | null;
  macdHistogram: number | null;
  roc10: number | null;
  /** Latest daily close. */
  close?: number | null;
  /** % change over the last 63 sessions (~3 months) - relative strength against the benchmark is built from it. */
  roc63?: number | null;
  /** The latest session was a gap-and-go (swingRules.detectGapAndGo); null when it wasn't or can't be told. */
  gapAndGo?: GapAndGo | null;
  /** Last two swing pivots: higher highs + higher lows, lower highs + lower lows, or mixed. */
  swing: "HH_HL" | "LH_LL" | "MIXED" | null;
  /** -1..1 mean of the available components; null below MIN_TREND_BARS of history. */
  trendScore: number | null;
  /** Each component's signed read, for transparency. */
  components: Array<{ name: string; score: number }>;
}

export const MIN_TREND_BARS = 50;

const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

function sma(values: number[], n: number): number | null {
  return values.length >= n ? mean(values.slice(-n)) : null;
}

function emaSeries(values: number[], n: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (n + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) out.push(values[i] * k + out[i - 1] * (1 - k));
  return out;
}

function ema(values: number[], n: number): number | null {
  return values.length >= n ? (emaSeries(values, n).at(-1) as number) : null;
}

/** Wilder RSI. */
export function rsi(closes: number[], n = 14): number | null {
  if (closes.length < n + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const change = closes[i] - closes[i - 1];
    if (change >= 0) gain += change;
    else loss -= change;
  }
  gain /= n;
  loss /= n;
  for (let i = n + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    gain = (gain * (n - 1) + Math.max(change, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-change, 0)) / n;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

/** Wilder ADX with +DI/-DI. */
export function adx(points: OhlcPoint[], n = 14): { adx: number; plusDi: number; minusDi: number } | null {
  if (points.length < n * 2 + 1) return null;
  const tr: number[] = [];
  const plusDm: number[] = [];
  const minusDm: number[] = [];
  for (let i = 1; i < points.length; i++) {
    const { high, low } = points[i];
    const prev = points[i - 1];
    const up = high - prev.high;
    const down = prev.low - low;
    tr.push(Math.max(high - low, Math.abs(high - prev.close), Math.abs(low - prev.close)));
    plusDm.push(up > down && up > 0 ? up : 0);
    minusDm.push(down > up && down > 0 ? down : 0);
  }
  let trSmooth = tr.slice(0, n).reduce((a, b) => a + b, 0);
  let plusSmooth = plusDm.slice(0, n).reduce((a, b) => a + b, 0);
  let minusSmooth = minusDm.slice(0, n).reduce((a, b) => a + b, 0);
  const dx: number[] = [];
  let plusDi = 0;
  let minusDi = 0;
  for (let i = n; i <= tr.length; i++) {
    if (i > n) {
      trSmooth = trSmooth - trSmooth / n + tr[i - 1];
      plusSmooth = plusSmooth - plusSmooth / n + plusDm[i - 1];
      minusSmooth = minusSmooth - minusSmooth / n + minusDm[i - 1];
    }
    plusDi = trSmooth > 0 ? (100 * plusSmooth) / trSmooth : 0;
    minusDi = trSmooth > 0 ? (100 * minusSmooth) / trSmooth : 0;
    const sum = plusDi + minusDi;
    dx.push(sum > 0 ? (100 * Math.abs(plusDi - minusDi)) / sum : 0);
  }
  if (dx.length < n) return null;
  let value = mean(dx.slice(0, n));
  for (let i = n; i < dx.length; i++) value = (value * (n - 1) + dx[i]) / n;
  return { adx: round(value), plusDi: round(plusDi), minusDi: round(minusDi) };
}

/** Last two swing pivots (a bar that is the extreme of +/-2 neighbours) over the recent window. */
export function swingStructure(points: OhlcPoint[], lookback = 60, window = 2): TrendComponents["swing"] {
  const recent = points.slice(-lookback);
  const highs: number[] = [];
  const lows: number[] = [];
  for (let i = window; i < recent.length - window; i++) {
    const slice = recent.slice(i - window, i + window + 1);
    if (slice.every((p) => p.high <= recent[i].high)) highs.push(recent[i].high);
    if (slice.every((p) => p.low >= recent[i].low)) lows.push(recent[i].low);
  }
  if (highs.length < 2 || lows.length < 2) return null;
  const hh = (highs.at(-1) as number) > (highs.at(-2) as number);
  const hl = (lows.at(-1) as number) > (lows.at(-2) as number);
  if (hh && hl) return "HH_HL";
  if (!hh && !hl) return "LH_LL";
  return "MIXED";
}

/** Trend/momentum components from daily bars (oldest first). */
export function computeTrendComponents(points: OhlcPoint[]): TrendComponents {
  const closes = points.map((p) => p.close);
  const last = closes.at(-1) ?? null;
  const s20 = sma(closes, 20);
  const s50 = sma(closes, 50);
  const s200 = sma(closes, 200);
  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const dmi = adx(points);
  const r = rsi(closes);
  let macdHistogram: number | null = null;
  if (closes.length >= 35) {
    const fast = emaSeries(closes, 12);
    const slow = emaSeries(closes, 26);
    const macd = fast.map((value, i) => value - slow[i]);
    const signal = emaSeries(macd.slice(25), 9);
    macdHistogram = (macd.at(-1) as number) - (signal.at(-1) as number);
  }
  const roc10 = closes.length > 10 && closes[closes.length - 11] > 0 ? ((closes.at(-1) as number) / closes[closes.length - 11] - 1) * 100 : null;
  const roc63 = closes.length > 63 && closes[closes.length - 64] > 0 ? ((closes.at(-1) as number) / closes[closes.length - 64] - 1) * 100 : null;
  const swing = swingStructure(points);

  const components: Array<{ name: string; score: number }> = [];
  if (last !== null && s50) components.push({ name: "price vs SMA50", score: clamp(((last - s50) / s50) * 100 / 3, -1, 1) });
  if (last !== null && s200) components.push({ name: "price vs SMA200", score: clamp(((last - s200) / s200) * 100 / 5, -1, 1) });
  if (e20 !== null && e50 !== null) components.push({ name: "EMA20 vs EMA50", score: clamp(((e20 - e50) / e50) * 100 / 1.5, -1, 1) });
  if (swing) components.push({ name: "swing structure", score: swing === "HH_HL" ? 1 : swing === "LH_LL" ? -1 : 0 });
  if (macdHistogram !== null && last) components.push({ name: "MACD histogram", score: Math.tanh(macdHistogram / (last * 0.002)) });
  if (r !== null) components.push({ name: "RSI14", score: clamp((r - 50) / 25, -1, 1) });
  if (roc10 !== null) components.push({ name: "10-day rate of change", score: Math.tanh(roc10 / 4) });
  // Price-volume confirmation: on-balance volume over 20 sessions - volume on up days vs down days.
  const recent = points.slice(-21);
  if (recent.length === 21 && recent.slice(1).every((p) => typeof p.volume === "number" && p.volume > 0)) {
    let signed = 0;
    let total = 0;
    for (let i = 1; i < recent.length; i++) {
      const v = recent[i].volume as number;
      signed += Math.sign(recent[i].close - recent[i - 1].close) * v;
      total += v;
    }
    if (total > 0) components.push({ name: "price-volume (OBV, 20d)", score: clamp((signed / total) * 2, -1, 1) });
  }

  return {
    bars: points.length,
    sma20: s20 === null ? null : round(s20),
    sma50: s50 === null ? null : round(s50),
    sma200: s200 === null ? null : round(s200),
    ema20: e20 === null ? null : round(e20),
    ema50: e50 === null ? null : round(e50),
    adx: dmi?.adx ?? null,
    plusDi: dmi?.plusDi ?? null,
    minusDi: dmi?.minusDi ?? null,
    rsi14: r === null ? null : round(r),
    macdHistogram: macdHistogram === null ? null : round(macdHistogram, 3),
    roc10: roc10 === null ? null : round(roc10),
    close: last === null ? null : round(last),
    roc63: roc63 === null ? null : round(roc63),
    gapAndGo: detectGapAndGo(points, s50),
    swing,
    trendScore: points.length >= MIN_TREND_BARS && components.length >= 4 ? round(mean(components.map((c) => c.score)), 3) : null,
    components: components.map((c) => ({ name: c.name, score: round(c.score, 3) })),
  };
}

/** Rolling annualized 20-day realized vol series (oldest first) - the history a stock's volatility level is ranked against. */
export function realizedVolSeries(points: OhlcPoint[], window = 20): number[] {
  const closes = points.map((p) => p.close);
  const out: number[] = [];
  for (let end = window; end < closes.length; end++) {
    const returns: number[] = [];
    for (let i = end - window + 1; i <= end; i++) if (closes[i] > 0 && closes[i - 1] > 0) returns.push(Math.log(closes[i] / closes[i - 1]));
    if (returns.length < window - 2) continue;
    const m = mean(returns);
    out.push(Math.sqrt((returns.reduce((sum, value) => sum + (value - m) ** 2, 0) / (returns.length - 1)) * 252));
  }
  return out;
}

/** IV rank = where today sits between the lookback min and max; IV percentile = share of days below today. Both 0-100. */
export function rankAndPercentile(history: number[], current: number): { rank: number; percentile: number } | null {
  const clean = history.filter((value) => Number.isFinite(value) && value > 0);
  if (clean.length < 60 || !(current > 0)) return null;
  const min = Math.min(...clean);
  const max = Math.max(...clean);
  return {
    rank: round(max > min ? ((current - min) / (max - min)) * 100 : 50, 1),
    percentile: round((clean.filter((value) => value < current).length / clean.length) * 100, 1),
  };
}

export interface VolatilityState {
  iv: number | null;
  rv: number | null;
  ivRvRatio: number | null;
  /** 0-100. India VIX history for indices; the stock's own daily ATM IV once 60+ days are stored; realized-vol history until then (source says which). */
  ivRank: number | null;
  ivPercentile: number | null;
  rankSource: "VIX" | "IV" | "REALIZED_VOL" | null;
  level: "LOW" | "NORMAL" | "HIGH" | "EXTREME" | null;
  /** Implied vs realized: is option premium rich or cheap? */
  pricing: "OVERPRICED" | "FAIR" | "UNDERPRICED" | null;
  /** 1-sigma move to expiry implied by IV, and the same from realized vol - % of spot. */
  impliedMovePercent: number | null;
  realizedMovePercent: number | null;
  /** Concrete evidence that realized vol may expand (never assumed). */
  expansionEvidence: string[];
}

export function computeVolatilityState(input: {
  iv: number | null;
  rv: number | null;
  rankHistory: number[] | null;
  rankCurrent: number | null;
  rankSource: "VIX" | "IV" | "REALIZED_VOL" | null;
  daysToExpiry: number;
  vixDetails?: IndiaVixDetailsDto | null;
  rvSeries?: number[];
  structureWarning?: boolean;
  eventBeforeExpiry?: boolean;
}): VolatilityState {
  const { iv, rv } = input;
  const ranked = input.rankHistory && input.rankCurrent !== null ? rankAndPercentile(input.rankHistory, input.rankCurrent) : null;
  const ivRvRatio = iv && rv ? round(iv / rv, 3) : null;
  const pctile = ranked?.percentile ?? null;
  const level = pctile === null ? (ivRvRatio === null ? null : "NORMAL") : pctile >= 90 ? "EXTREME" : pctile >= 65 ? "HIGH" : pctile <= 25 ? "LOW" : "NORMAL";
  const pricing = ivRvRatio === null ? null : ivRvRatio >= 1.25 ? "OVERPRICED" : ivRvRatio <= 0.9 ? "UNDERPRICED" : "FAIR";
  const years = Math.max(input.daysToExpiry, 0) / 365;
  const expansionEvidence: string[] = [];
  if (input.rvSeries && input.rvSeries.length >= 10) {
    const recent = input.rvSeries.slice(-5);
    const before = input.rvSeries.slice(-10, -5);
    if (mean(recent) > mean(before) * 1.15) expansionEvidence.push("realized volatility rising over the last week");
  }
  if (input.vixDetails?.trend === "RISING") expansionEvidence.push("India VIX trending up");
  if (input.structureWarning) expansionEvidence.push("price pressing a range boundary");
  if (input.eventBeforeExpiry) expansionEvidence.push("scheduled event before expiry");
  if (level === "LOW" && ranked) expansionEvidence.push(`volatility near its 1-year low (percentile ${ranked.percentile}) - tends to mean-revert upward`);
  return {
    iv,
    rv,
    ivRvRatio,
    ivRank: ranked?.rank ?? null,
    ivPercentile: pctile,
    rankSource: ranked ? input.rankSource : null,
    level,
    pricing,
    impliedMovePercent: iv && years > 0 ? round(iv * Math.sqrt(years) * 100) : null,
    realizedMovePercent: rv && years > 0 ? round(rv * Math.sqrt(years) * 100) : null,
    expansionEvidence,
  };
}

export type StructureState =
  | "RANGE_INTACT"
  | "BREAKOUT_WARNING_UP"
  | "BREAKOUT_WARNING_DOWN"
  | "BREAKOUT_UP"
  | "BREAKOUT_DOWN"
  | "FAILED_BREAKOUT_UP"
  | "FAILED_BREAKOUT_DOWN"
  | "OPEN_SPACE"
  | "UNKNOWN";

export interface StructureRead {
  state: StructureState;
  detail: string;
  support: number | null;
  resistance: number | null;
}

export interface MinuteBar {
  t: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
}

const BREAK_MARGIN = 0.001;
const WARNING_ZONE = 0.003;
const CONFIRM_BARS = 5;
const FAILED_LOOKBACK_MIN = 45;

/**
 * Range / breakout structure against the daily support and resistance
 * (§§13-15): approaching a boundary with rising participation is a WARNING
 * (the range is weakening); holding beyond it for CONFIRM_BARS minutes with
 * participation is a confirmed BREAKOUT; breaking it and closing back
 * inside within FAILED_LOOKBACK_MIN is a FAILED breakout.
 */
export function detectStructure(input: { spot: number; support: number | null; resistance: number | null; bars: MinuteBar[]; intraday: IntradayState | null }): StructureRead {
  const { spot, support, resistance, bars, intraday } = input;
  const base = { support, resistance };
  if (support === null && resistance === null) return { state: "UNKNOWN", detail: "No support/resistance levels available", ...base };
  const last = bars.at(-1);
  const recent = last ? bars.filter((bar) => bar.t > last.t - FAILED_LOOKBACK_MIN * 60_000) : [];
  const lastCloses = bars.slice(-CONFIRM_BARS).map((bar) => bar.close);
  const participation = intraday?.volumeSurge ?? null;
  const velocity = intraday?.velocityPctPerMin ?? 0;
  const confirmed = (holds: boolean) => holds && lastCloses.length >= CONFIRM_BARS && (participation === null || participation >= 1.2);

  if (resistance !== null) {
    const holdsAbove = lastCloses.length >= CONFIRM_BARS && lastCloses.every((close) => close > resistance * (1 + BREAK_MARGIN / 2));
    if (confirmed(holdsAbove) && velocity >= 0) return { state: "BREAKOUT_UP", detail: `Holding above resistance ${resistance} for ${CONFIRM_BARS}+ minutes with participation`, ...base };
    if (recent.some((bar) => bar.high > resistance * (1 + BREAK_MARGIN)) && spot < resistance) {
      return { state: "FAILED_BREAKOUT_UP", detail: `Broke above ${resistance} within the last ${FAILED_LOOKBACK_MIN} minutes and fell back below`, ...base };
    }
    if (spot > resistance * (1 + BREAK_MARGIN)) return { state: "BREAKOUT_WARNING_UP", detail: `Above resistance ${resistance} but not yet confirmed`, ...base };
    if (spot >= resistance * (1 - WARNING_ZONE) && ((participation ?? 0) >= 1.3 || velocity > 0.01)) {
      return { state: "BREAKOUT_WARNING_UP", detail: `Pressing resistance ${resistance} with rising momentum/participation - range conditions weakening`, ...base };
    }
  }
  if (support !== null) {
    const holdsBelow = lastCloses.length >= CONFIRM_BARS && lastCloses.every((close) => close < support * (1 - BREAK_MARGIN / 2));
    if (confirmed(holdsBelow) && velocity <= 0) return { state: "BREAKOUT_DOWN", detail: `Holding below support ${support} for ${CONFIRM_BARS}+ minutes with participation`, ...base };
    if (recent.some((bar) => bar.low < support * (1 - BREAK_MARGIN)) && spot > support) {
      return { state: "FAILED_BREAKOUT_DOWN", detail: `Broke below ${support} within the last ${FAILED_LOOKBACK_MIN} minutes and recovered`, ...base };
    }
    if (spot < support * (1 - BREAK_MARGIN)) return { state: "BREAKOUT_WARNING_DOWN", detail: `Below support ${support} but not yet confirmed`, ...base };
    if (spot <= support * (1 + WARNING_ZONE) && ((participation ?? 0) >= 1.3 || velocity < -0.01)) {
      return { state: "BREAKOUT_WARNING_DOWN", detail: `Pressing support ${support} with rising momentum/participation - range conditions weakening`, ...base };
    }
  }
  if (support !== null && resistance !== null && spot > support && spot < resistance) return { state: "RANGE_INTACT", detail: `Inside ${support}-${resistance}`, ...base };
  return { state: "OPEN_SPACE", detail: "Price is beyond the nearest known level on one side", ...base };
}

export type RegimeState =
  | "STRONG_BULL"
  | "BULL"
  | "MILD_BULL"
  | "NEUTRAL_BULL"
  | "RANGE"
  | "SIDEWAYS_LOW_VOL"
  | "SIDEWAYS_HIGH_VOL"
  | "NEUTRAL"
  | "NEUTRAL_BEAR"
  | "MILD_BEAR"
  | "BEAR"
  | "STRONG_BEAR"
  | "HIGH_VOLATILITY"
  | "PANIC"
  | "EVENT_MODE"
  | "GAP_MODE"
  | "EXPIRY_MODE"
  | "UNSTABLE"
  | "DATA_UNCERTAIN";

export interface MarketStateDto {
  state: RegimeState;
  /** Conditions layered on top of the primary state (expiry day, event ahead, high vol...). */
  overlays: RegimeState[];
  /** The directional read on its own (null without enough history). */
  trendState: RegimeState | null;
  trend: TrendComponents | null;
  volatility: VolatilityState;
  structure: StructureRead;
  /** Why this state - each line one component. */
  reasons: string[];
  /** Set when the state itself forbids new trades (§§3, 13, 15, 22). */
  blocked: { code: ReasonCode; reason: string } | null;
}

export interface MarketStateInput {
  dataQualityScore: number;
  minDataQuality: number;
  trend: TrendComponents | null;
  volatility: VolatilityState;
  structure: StructureRead;
  condition: MarketCondition;
  vixDetails?: IndiaVixDetailsDto | null;
  dayChangePercent: number | null;
  gapPercent: number | null;
  minutesSinceOpen: number | null;
  daysToExpiry: number;
  eventInProgress: string | null;
  highEventBeforeExpiry: string | null;
}

const LABEL: Record<RegimeState, string> = {
  STRONG_BULL: "strongly bullish",
  BULL: "bullish",
  MILD_BULL: "mildly bullish",
  NEUTRAL_BULL: "neutral with a bullish lean",
  RANGE: "range-bound",
  SIDEWAYS_LOW_VOL: "sideways with low volatility",
  SIDEWAYS_HIGH_VOL: "sideways with high volatility",
  NEUTRAL: "neutral",
  NEUTRAL_BEAR: "neutral with a bearish lean",
  MILD_BEAR: "mildly bearish",
  BEAR: "bearish",
  STRONG_BEAR: "strongly bearish",
  HIGH_VOLATILITY: "in a high-volatility state",
  PANIC: "in panic",
  EVENT_MODE: "in event mode",
  GAP_MODE: "in an unresolved gap",
  EXPIRY_MODE: "in expiry mode",
  UNSTABLE: "unstable",
  DATA_UNCERTAIN: "not readable (insufficient data)",
};
export const regimeLabel = (state: RegimeState) => LABEL[state];

/** Directional state from the trend score and ADX; null without history. */
export function directionalState(trend: TrendComponents | null): RegimeState | null {
  if (!trend || trend.trendScore === null) return null;
  const ts = trend.trendScore;
  const strong = (trend.adx ?? 0) >= 25;
  const side = ts > 0 ? "BULL" : "BEAR";
  // §9: low ADX = no trend. Oscillator momentum inside a trendless market is noise, not a direction.
  if (trend.adx !== null && trend.adx < 18 && Math.abs(ts) < 0.4) return null;
  if (Math.abs(ts) >= 0.6 && strong) return `STRONG_${side}` as RegimeState;
  if (Math.abs(ts) >= 0.4) return side as RegimeState;
  if (Math.abs(ts) >= 0.25) return `MILD_${side}` as RegimeState;
  if (Math.abs(ts) >= 0.12 && (trend.adx ?? 0) >= 18) return `NEUTRAL_${side}` as RegimeState;
  return null; // no trend - sideways family
}

export function classifyMarketState(input: MarketStateInput): MarketStateDto {
  const { trend, volatility, structure } = input;
  const reasons: string[] = [];
  const overlays: RegimeState[] = [];
  const trendState = directionalState(trend);
  const build = (state: RegimeState, blocked: MarketStateDto["blocked"] = null): MarketStateDto => ({ state, overlays, trendState, trend, volatility, structure, reasons, blocked });

  if (trend?.trendScore !== null && trend) {
    reasons.push(`trend score ${trend.trendScore} (${trend.components.map((c) => `${c.name} ${c.score}`).join(", ")})`);
    if (trend.adx !== null) reasons.push(`ADX ${trend.adx}${trend.adx >= 25 ? " (trending)" : trend.adx < 18 ? " (no trend)" : ""}`);
  }
  if (volatility.level) reasons.push(`volatility ${volatility.level}${volatility.ivPercentile !== null ? ` (percentile ${volatility.ivPercentile}, ${volatility.rankSource})` : ""}`);
  if (volatility.pricing) reasons.push(`options ${volatility.pricing.toLowerCase()} vs realized (IV/RV ${volatility.ivRvRatio})`);
  reasons.push(`structure ${structure.state}: ${structure.detail}`);

  if (input.daysToExpiry < 1) overlays.push("EXPIRY_MODE");
  if (input.highEventBeforeExpiry) overlays.push("EVENT_MODE");
  if (volatility.level === "HIGH" || volatility.level === "EXTREME") overlays.push("HIGH_VOLATILITY");

  // §3 - nothing is read from bad or missing data.
  if (input.dataQualityScore < input.minDataQuality) {
    reasons.unshift(`data quality ${Math.round(input.dataQualityScore * 100)}% below the tradable floor`);
    return build("DATA_UNCERTAIN", { code: "DATA_STALE", reason: "Market data quality below the tradable floor" });
  }
  if (!trend || trend.trendScore === null) {
    reasons.unshift(`only ${trend?.bars ?? 0} daily bars - at least ${MIN_TREND_BARS} are needed to read the regime`);
    return build("DATA_UNCERTAIN", { code: "INSUFFICIENT_HISTORY", reason: `Not enough daily history to determine the regime (${trend?.bars ?? 0}/${MIN_TREND_BARS} bars)` });
  }

  const dayChange = input.dayChangePercent ?? 0;
  if ((input.vixDetails?.isSpike && dayChange <= -1.5) || dayChange <= -3 || (volatility.level === "EXTREME" && dayChange <= -2)) {
    reasons.unshift(`panic: day change ${dayChange}%${input.vixDetails?.isSpike ? " with a VIX spike" : ""}`);
    return build("PANIC", { code: "MARKET_UNSTABLE", reason: "Panic conditions - no new trades until the market stabilizes" });
  }
  if (input.eventInProgress) {
    reasons.unshift(`event in progress: ${input.eventInProgress}`);
    return build("EVENT_MODE", { code: "EVENT_RISK", reason: `Event in progress (${input.eventInProgress}) - waiting for the reaction to settle` });
  }
  if (input.gapPercent !== null && Math.abs(input.gapPercent) >= 1 && input.minutesSinceOpen !== null && input.minutesSinceOpen < 60) {
    reasons.unshift(`${input.gapPercent}% gap, ${input.minutesSinceOpen} minutes into the session`);
    return build("GAP_MODE", { code: "GAP_UNRESOLVED", reason: `${input.gapPercent > 0 ? "Gap up" : "Gap down"} of ${Math.abs(input.gapPercent)}% not yet resolved - wait for the first hour` });
  }
  if (structure.state === "FAILED_BREAKOUT_UP" || structure.state === "FAILED_BREAKOUT_DOWN") {
    reasons.unshift(structure.detail);
    return build("UNSTABLE", { code: "FAILED_BREAKOUT", reason: `Failed breakout (${structure.detail}) - wait for a new structure` });
  }
  if (input.condition === "VOLATILITY_EXPANSION" && Math.abs(trend.trendScore) < 0.3) {
    reasons.unshift("volatility expanding with no directional structure");
    return build("UNSTABLE", { code: "MARKET_UNSTABLE", reason: "Volatility expanding without a directional structure" });
  }
  if (input.highEventBeforeExpiry && input.condition === "EVENT_DRIVEN") {
    reasons.unshift(`event before expiry: ${input.highEventBeforeExpiry}`);
    return build("EVENT_MODE");
  }

  // A confirmed breakout moves a range into a direction (§14).
  let state: RegimeState | null = trendState;
  if (structure.state === "BREAKOUT_UP" && (state === null || state.endsWith("BEAR"))) state = "MILD_BULL";
  if (structure.state === "BREAKOUT_DOWN" && (state === null || state.endsWith("BULL"))) state = "MILD_BEAR";

  if (state === null) {
    if (volatility.level === "EXTREME") state = "HIGH_VOLATILITY";
    else if (volatility.level === "HIGH") state = "SIDEWAYS_HIGH_VOL";
    else if (volatility.level === "LOW") state = "SIDEWAYS_LOW_VOL";
    else if (structure.state === "RANGE_INTACT") state = "RANGE";
    else state = "NEUTRAL";
  } else if (volatility.level === "EXTREME" && !state.startsWith("STRONG")) {
    state = "HIGH_VOLATILITY";
  }
  return build(state);
}

export interface CandidateSet {
  candidates: StrategyType[];
  /** Why the state offers nothing (NO TRADE / WAIT), with its code. */
  none: { code: ReasonCode; reason: string } | null;
}

export const BULL_STATES: RegimeState[] = ["STRONG_BULL", "BULL", "MILD_BULL", "NEUTRAL_BULL"];
export const BEAR_STATES: RegimeState[] = ["STRONG_BEAR", "BEAR", "MILD_BEAR", "NEUTRAL_BEAR"];

/**
 * §25 candidate matrix. Defined-risk structures only - unlimited-risk ones
 * (short straddle/strangle, ratio spreads) only as opt-in extras in the
 * high-premium sideways states, where their own risk gates still apply.
 */
export function candidatesForState(ms: MarketStateDto): CandidateSet {
  if (ms.blocked && ms.state !== "EVENT_MODE") return { candidates: [], none: ms.blocked };
  const vol = ms.volatility;
  const cheap = vol.pricing === "UNDERPRICED" || vol.level === "LOW";
  const expansion = cheap && vol.expansionEvidence.length > 0;
  const lean = ms.trend?.trendScore ?? 0;
  const out: StrategyType[] = [];
  const add = (...items: StrategyType[]) => out.push(...items);

  switch (ms.state) {
    case "EVENT_MODE":
      // Direction is not assumed into an event - only non-directional, defined-risk structures, each gated on the event's implied vs historical move.
      add("LONG_STRADDLE", "LONG_STRANGLE", "IRON_CONDOR");
      break;
    case "STRONG_BULL":
      add("LONG_CALL", "BULL_CALL_SPREAD", "BULL_PUT_SPREAD");
      if (expansion) add("CALL_BACKSPREAD");
      break;
    case "BULL":
      add("BULL_CALL_SPREAD", "BULL_PUT_SPREAD", "LONG_CALL");
      break;
    case "MILD_BULL":
    case "NEUTRAL_BULL":
      add("BULL_CALL_SPREAD", "BULL_PUT_SPREAD");
      if (vol.level === "LOW") add("DIAGONAL_SPREAD");
      // Neutral with only a lean: the range structure too, after the directional ones. On 2 Nov NIFTY sat here all
      // morning, both bull spreads failed (support 3.7% below, confidence LOW) and the condor - the strategy with a
      // proven index edge - was never tried. Its own gates (short strikes outside support/resistance, edge after
      // costs) still decide.
      if (ms.state === "NEUTRAL_BULL") add("IRON_CONDOR");
      break;
    case "STRONG_BEAR":
      add("LONG_PUT", "BEAR_PUT_SPREAD", "BEAR_CALL_SPREAD");
      if (expansion) add("PUT_BACKSPREAD");
      break;
    case "BEAR":
      add("BEAR_PUT_SPREAD", "BEAR_CALL_SPREAD", "LONG_PUT");
      break;
    case "MILD_BEAR":
    case "NEUTRAL_BEAR":
      add("BEAR_PUT_SPREAD", "BEAR_CALL_SPREAD");
      if (vol.level === "LOW") add("DIAGONAL_SPREAD");
      if (ms.state === "NEUTRAL_BEAR") add("IRON_CONDOR"); // see NEUTRAL_BULL
      break;
    case "RANGE":
    case "NEUTRAL":
      add("IRON_CONDOR", lean < 0 ? "PUT_BUTTERFLY" : "BUTTERFLY");
      if (expansion) add("LONG_STRANGLE");
      break;
    case "SIDEWAYS_LOW_VOL":
      add(lean < 0 ? "PUT_BUTTERFLY" : "BUTTERFLY", "IRON_CONDOR", "CALENDAR_SPREAD");
      if (expansion) add("LONG_STRADDLE", "LONG_STRANGLE");
      break;
    case "SIDEWAYS_HIGH_VOL":
      add("IRON_CONDOR", "IRON_BUTTERFLY", "SHORT_STRANGLE");
      break;
    case "HIGH_VOLATILITY":
      add("IRON_CONDOR", lean >= 0 ? "BULL_PUT_SPREAD" : "BEAR_CALL_SPREAD");
      break;
    default:
      break;
  }
  // High volatility layered on a direction: the premium-selling version of the view first (§§18-19).
  if (ms.overlays.includes("HIGH_VOLATILITY") && (BULL_STATES.includes(ms.state) || BEAR_STATES.includes(ms.state))) {
    const credit: StrategyType = BULL_STATES.includes(ms.state) ? "BULL_PUT_SPREAD" : "BEAR_CALL_SPREAD";
    out.splice(out.indexOf(credit), 1);
    out.unshift(credit);
  }
  // Cheap vol with expansion evidence and a direction: owning the option becomes a candidate (§21).
  if (expansion && BULL_STATES.includes(ms.state) && !out.includes("LONG_CALL")) add("LONG_CALL");
  if (expansion && BEAR_STATES.includes(ms.state) && !out.includes("LONG_PUT")) add("LONG_PUT");

  const candidates = [...new Set(out)];
  return {
    candidates,
    none: candidates.length ? null : { code: "NO_STRATEGY_PASSES", reason: `Market is ${regimeLabel(ms.state)} - no strategy family fits this state` },
  };
}

/** Last computed state per symbol - read by the trade monitor to check whether the thesis still holds. */
const lastStates = new Map<string, { state: MarketStateDto; at: number }>();
export function rememberMarketState(symbol: string, state: MarketStateDto, at = Date.now()): void {
  lastStates.set(symbol.toUpperCase(), { state, at });
}
export function getLastMarketState(symbol: string, maxAgeMs = 10 * 60_000, now = Date.now()): MarketStateDto | null {
  const entry = lastStates.get(symbol.toUpperCase());
  return entry && now - entry.at <= maxAgeMs ? entry.state : null;
}
