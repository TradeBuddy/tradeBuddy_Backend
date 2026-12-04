import { computeTrendComponents, type OhlcPoint } from "./marketState.service.js";
import { supertrendDirection } from "./candleSignals.js";

/**
 * TradingView-default indicators read as one directional score (-1 bearish .. +1 bullish) from daily bars - the
 * INDICATORS evidence group of the prediction engine. Each indicator is read the trend-following way a chart user
 * reads it (price above its averages / bands, momentum positive, the stronger DMI side leading in a trending market).
 *
 * The read is GATED (featureWeights TA_INDICATORS): it is shown in the prediction's evidence but carries weight only
 * once indicatorValidation.service.ts finds out-of-sample lift over the engine's own prediction and an admin applies
 * it. Pure; bars oldest first, the last one the decision bar.
 */

export interface IndicatorComponent {
  name: string;
  /** The indicator's own value (RSI 61.2, ADX 27, %B 0.84 ...). */
  value: number;
  /** Its signed read, -1..1. */
  score: number;
}

export interface IndicatorReadDto {
  score: number;
  detail: string;
  components: IndicatorComponent[];
}

/** EMA 50 needs 50 bars and ADX 14 needs 29; below this the read is null rather than half-formed. */
export const MIN_INDICATOR_BARS = 50;
/** Fewer than this many indicators available -> no read. */
const MIN_COMPONENTS = 4;
/** ADX below this is a range: DMI's leading side says nothing; at ADX_FULL it counts in full. */
const ADX_FLOOR = 15;
const ADX_FULL = 40;
const BB_LENGTH = 20;
const BB_MULT = 2;
const ST_FACTOR = 3;
const ST_ATR = 10;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;

/** `ta.bb(close, 20, 2)` %B of the last bar: 0 at the lower band, 1 at the upper. Null without enough bars or a flat band. */
export function bollingerPercentB(closes: number[], length = BB_LENGTH, mult = BB_MULT): number | null {
  if (closes.length < length) return null;
  const window = closes.slice(-length);
  const basis = window.reduce((sum, value) => sum + value, 0) / length;
  // Pine's ta.stdev is the population standard deviation.
  const dev = Math.sqrt(window.reduce((sum, value) => sum + (value - basis) ** 2, 0) / length);
  if (!(dev > 0)) return null;
  const upper = basis + mult * dev;
  const lower = basis - mult * dev;
  return ((closes.at(-1) as number) - lower) / (upper - lower);
}

export function indicatorRead(points: OhlcPoint[]): IndicatorReadDto | null {
  if (points.length < MIN_INDICATOR_BARS) return null;
  const closes = points.map((p) => p.close);
  const last = closes.at(-1) as number;
  const trend = computeTrendComponents(points);
  const components: IndicatorComponent[] = [];

  if (trend.ema20 !== null && trend.ema50 !== null && trend.ema50 > 0) {
    components.push({ name: "EMA 20/50", value: round(((trend.ema20 - trend.ema50) / trend.ema50) * 100), score: clamp(((trend.ema20 - trend.ema50) / trend.ema50) * 100 / 1.5, -1, 1) });
  }
  if (trend.rsi14 !== null) components.push({ name: "RSI 14", value: trend.rsi14, score: clamp((trend.rsi14 - 50) / 25, -1, 1) });
  if (trend.macdHistogram !== null && last > 0) {
    components.push({ name: "MACD 12/26/9 histogram", value: trend.macdHistogram, score: Math.tanh(trend.macdHistogram / (last * 0.002)) });
  }
  if (trend.adx !== null && trend.plusDi !== null && trend.minusDi !== null) {
    const strength = clamp((trend.adx - ADX_FLOOR) / (ADX_FULL - ADX_FLOOR), 0, 1);
    components.push({ name: "ADX/DMI 14", value: trend.adx, score: Math.sign(trend.plusDi - trend.minusDi) * strength });
  }
  const st = supertrendDirection(points.map((p) => ({ timestamp: new Date(0), open: p.close, high: p.high, low: p.low, close: p.close })), ST_FACTOR, ST_ATR).at(-1);
  // Pine's convention: -1 = uptrend, 1 = downtrend.
  if (st !== null && st !== undefined) components.push({ name: "Supertrend 10/3", value: -st, score: -st });
  const percentB = bollingerPercentB(closes);
  if (percentB !== null) components.push({ name: "Bollinger 20/2 %B", value: round(percentB), score: clamp((percentB - 0.5) * 2, -1, 1) });

  if (components.length < MIN_COMPONENTS) return null;
  const score = round(clamp(components.reduce((sum, c) => sum + c.score, 0) / components.length, -1, 1), 3);
  const describe = (c: IndicatorComponent) => {
    if (c.name.startsWith("Supertrend")) return `Supertrend ${c.value > 0 ? "up" : "down"}`;
    if (c.name.startsWith("ADX")) return `ADX ${c.value}${c.score > 0 ? " +DI leads" : c.score < 0 ? " -DI leads" : " (no trend)"}`;
    if (c.name.startsWith("EMA")) return `EMA20 ${c.value >= 0 ? "above" : "below"} EMA50 (${c.value}%)`;
    if (c.name.startsWith("MACD")) return `MACD hist ${c.value > 0 ? "+" : ""}${c.value}`;
    if (c.name.startsWith("Bollinger")) return `%B ${c.value}`;
    return `${c.name} ${c.value}`;
  };
  return {
    score,
    detail: components.map(describe).join(", "),
    components: components.map((c) => ({ ...c, score: round(c.score, 3) })),
  };
}
