import { indicatorRead } from "./indicatorRead.js";
import { logger } from "../utils/logger.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import * as candleRepository from "../repositories/candle.repository.js";
import type { TechnicalContextDto } from "../models/technicalContext.model.js";
import { computeTrendComponents, realizedVolSeries, type TrendComponents } from "./marketState.service.js";
import { getIvHistory } from "./ivHistory.service.js";

/** ~1 year of daily bars: enough for SMA200, ADX and a volatility rank. */
const LONG_LOOKBACK_DAYS = 400;
/** ~45 calendar days of sessions - the window levels and the medium-term change have always used. */
const LEVEL_LOOKBACK_BARS = 31;

const NEUTRAL_CONTEXT: TechnicalContextDto = {
  mediumTermChangePercent: null,
  shortTermChangePercent: null,
  nearestSupport: null,
  nearestResistance: null,
  distanceToNearestLevelPercent: null,
};

// Looked up on every radar scan tick (every 3s per tracked symbol - see
// radar.service.ts's startRadarScanner), so a short per-symbol TTL cache is
// what keeps this from re-running two candle range queries per symbol per
// tick - same shape as marketRegime.service.ts's VIX instrument cache.
const contextCache = new Map<string, { context: TechnicalContextDto; cachedAt: number }>();
const CONTEXT_CACHE_TTL_MS = 60_000;

/** A candle must be the local extreme within +/- this many neighbors to count as a swing pivot. */
const PIVOT_WINDOW = 2;

export interface OhlcPoint {
  open?: number | null;
  high: number;
  low: number;
  close: number;
  volume?: number | null;
}

function toOhlc(rows: Array<{ open?: unknown; high: unknown; low: unknown; close: unknown; volume?: unknown }>): OhlcPoint[] {
  return rows.map((row) => ({ open: row.open === null || row.open === undefined ? null : Number(row.open), high: Number(row.high), low: Number(row.low), close: Number(row.close), volume: row.volume === null || row.volume === undefined ? null : Number(row.volume) }));
}

function percentChange(points: OhlcPoint[]): number | null {
  if (points.length < 2) return null;
  const first = points[0].close;
  const last = points[points.length - 1].close;
  if (!(first > 0)) return null;
  return Math.round(((last - first) / first) * 10000) / 100;
}

/**
 * One-day close-to-close ratios no real session produces for an F&O stock,
 * but a split / bonus / demerger / large special dividend on unadjusted
 * candles does (2:1 split -> 0.5, 1:1 bonus -> 0.5, Tata Motors' Oct-2025
 * demerger -> 0.6, reverse split -> 2+). The worst genuine F&O one-day
 * crashes (IndusInd Bank, Mar 2025: -27%) stay well above 0.65.
 */
const CORPORATE_ACTION_DROP_RATIO = 0.65;
const CORPORATE_ACTION_JUMP_RATIO = 1.9;

/**
 * Index of the first bar after the most recent split-sized break (0 = no
 * break), also checking today's live spot against the last stored close.
 * Unadjusted prices on either side of such a break aren't comparable, so
 * trend / levels / volatility may only use the bars after it.
 */
export function findCorporateActionBreak(points: OhlcPoint[], spot: number | null): { from: number; ratio: number } | null {
  const closes = points.map((point) => point.close);
  if (spot !== null && spot > 0) closes.push(spot);
  for (let i = closes.length - 1; i >= 1; i--) {
    const prev = closes[i - 1];
    if (!(prev > 0) || !(closes[i] > 0)) continue;
    const ratio = closes[i] / prev;
    if (ratio <= CORPORATE_ACTION_DROP_RATIO || ratio >= CORPORATE_ACTION_JUMP_RATIO) {
      return { from: i, ratio: Math.round(ratio * 1000) / 1000 };
    }
  }
  return null;
}

const RV_WINDOW = 20;
const ATR_WINDOW = 14;

/** Annualized stdev of daily log returns over the last RV_WINDOW closes; null with too little clean history. */
export function realizedVolatility(points: OhlcPoint[]): number | null {
  const closes = points.slice(-(RV_WINDOW + 1)).map((point) => point.close);
  if (closes.length < 10 || closes.some((close) => !(close > 0))) return null;

  const returns = closes.slice(1).map((close, i) => Math.log(close / closes[i]));
  const mean = returns.reduce((sum, r) => sum + r, 0) / returns.length;
  const variance = returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / (returns.length - 1);
  return Math.round(Math.sqrt(variance * 252) * 10000) / 10000;
}

/** Average True Range over ATR_WINDOW bars, as % of spot. */
export function atrPercent(points: OhlcPoint[], spot: number): number | null {
  if (points.length < ATR_WINDOW + 1 || !(spot > 0)) return null;
  const recent = points.slice(-(ATR_WINDOW + 1));
  let total = 0;
  for (let i = 1; i < recent.length; i++) {
    const { high, low } = recent[i];
    const prevClose = recent[i - 1].close;
    total += Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
  }
  return Math.round((total / ATR_WINDOW / spot) * 10000) / 100;
}

/**
 * Pragmatic pivot-based support/resistance: a candle's high/low counts as a
 * swing level when it's the most extreme within a small local window either
 * side. Not a full clustering/zone algorithm, but enough to give "is spot
 * sitting right at a known level or out in open space" a real,
 * data-derived answer instead of a guess.
 */
export function findNearestLevels(points: OhlcPoint[], spot: number): { support: number | null; resistance: number | null } {
  let support: number | null = null;
  let resistance: number | null = null;

  for (let i = PIVOT_WINDOW; i < points.length - PIVOT_WINDOW; i++) {
    const window = points.slice(i - PIVOT_WINDOW, i + PIVOT_WINDOW + 1);
    const { high, low } = points[i];

    const isPivotHigh = window.every((p) => p.high <= high);
    const isPivotLow = window.every((p) => p.low >= low);

    if (isPivotHigh && high > spot && (resistance === null || high < resistance)) {
      resistance = high;
    }
    if (isPivotLow && low < spot && (support === null || low > support)) {
      support = low;
    }
  }

  return { support, resistance };
}

/**
 * Feeds scoring.service.ts's trend-strength, support/resistance, and
 * multi-timeframe-alignment Confidence Engine factors. Every failure path
 * (no instrument, no synced candles yet, DB error) returns the same
 * all-null neutral context rather than throwing - a stale/missing
 * technical read should make those three factors neutral, not take down
 * the whole opportunity scan.
 */
export async function getTechnicalContext(underlyingSymbol: string, spot: number): Promise<TechnicalContextDto> {
  const cached = contextCache.get(underlyingSymbol);
  const now = Date.now();
  // Levels are measured from the spot they were computed at. Once price crosses one (exactly when a
  // LEVEL_BREAK trigger re-runs the scan) the cached pair is on the wrong side - recompute from this spot.
  const { nearestSupport: s, nearestResistance: r, intradaySupport: is, intradayResistance: ir } = cached?.context ?? NEUTRAL_CONTEXT;
  const below = (level: number | null | undefined) => level === null || level === undefined || level < spot;
  const above = (level: number | null | undefined) => level === null || level === undefined || level > spot;
  const levelsHold = below(s) && above(r) && below(is) && above(ir);
  if (cached && now - cached.cachedAt < CONTEXT_CACHE_TTL_MS && levelsHold) {
    return cached.context;
  }

  try {
    const instrument = await instrumentRepository.findBySymbol(underlyingSymbol);
    if (!instrument) {
      contextCache.set(underlyingSymbol, { context: NEUTRAL_CONTEXT, cachedAt: now });
      return NEUTRAL_CONTEXT;
    }

    const to = new Date();
    const dailyFrom = new Date(to);
    dailyFrom.setUTCDate(dailyFrom.getUTCDate() - LONG_LOOKBACK_DAYS);
    const hourlyFrom = new Date(to);
    hourlyFrom.setUTCDate(hourlyFrom.getUTCDate() - 5);

    const isIndex = String(instrument.instrumentType) === "INDEX";
    const vixInstrument = isIndex ? await instrumentRepository.findBySymbol("INDIA VIX") : null;
    const [allDailyCandles, hourlyCandles, vixCandles, ivHistory] = await Promise.all([
      candleRepository.findRange(instrument.id, "day", dailyFrom, to),
      candleRepository.findRange(instrument.id, "1hour", hourlyFrom, to),
      vixInstrument ? candleRepository.findRange(vixInstrument.id, "day", dailyFrom, to) : Promise.resolve([]),
      isIndex ? Promise.resolve([]) : getIvHistory(underlyingSymbol),
    ]);

    // Indices don't split; for a stock, anything before a split-sized break is dropped (Radar spec §2).
    const rawDaily = toOhlc(allDailyCandles);
    const rawHourly = toOhlc(hourlyCandles);
    const dailyBreak = isIndex ? null : findCorporateActionBreak(rawDaily, spot);
    const hourlyBreak = isIndex ? null : findCorporateActionBreak(rawHourly, spot);
    const longPoints = dailyBreak ? rawDaily.slice(dailyBreak.from) : rawDaily;
    if (dailyBreak) logger.warn({ underlyingSymbol, ratio: dailyBreak.ratio, barsDropped: dailyBreak.from }, "Split-sized price break in stored candles - using only post-break history");
    // Levels and the medium-term change keep their original ~45-day window.
    const dailyPoints = longPoints.slice(-LEVEL_LOOKBACK_BARS);
    const hourlyPoints = hourlyBreak ? rawHourly.slice(hourlyBreak.from) : rawHourly;

    const { support, resistance } = findNearestLevels(dailyPoints, spot);
    const intraday = findNearestLevels(hourlyPoints, spot);
    const distances = [support, resistance]
      .filter((level): level is number => level !== null)
      .map((level) => Math.abs(spot - level));
    const distanceToNearestLevelPercent =
      distances.length > 0 && spot > 0 ? Math.round((Math.min(...distances) / spot) * 10000) / 100 : null;

    const context: TechnicalContextDto = {
      mediumTermChangePercent: percentChange(dailyPoints),
      shortTermChangePercent: percentChange(hourlyPoints),
      nearestSupport: support,
      nearestResistance: resistance,
      intradaySupport: intraday.support,
      intradayResistance: intraday.resistance,
      distanceToNearestLevelPercent,
      realizedVolatility: realizedVolatility(dailyPoints),
      atrPercent: atrPercent(dailyPoints, spot),
      trend: computeTrendComponents(longPoints),
      indicatorRead: indicatorRead(longPoints),
      rvSeries: realizedVolSeries(longPoints),
      vixHistory: vixCandles.length ? vixCandles.map((candle) => Number(candle.close) / 100) : null,
      ivHistory: ivHistory.length ? ivHistory : null,
      corporateActionSuspected: dailyBreak ? { barsDropped: dailyBreak.from, ratio: dailyBreak.ratio } : null,
    };

    contextCache.set(underlyingSymbol, { context, cachedAt: now });
    return context;
  } catch (error) {
    logger.warn({ error, underlyingSymbol }, "Failed to compute technical context - using neutral defaults");
    return NEUTRAL_CONTEXT;
  }
}

const dailyTrendCache = new Map<string, { trend: TrendComponents | null; cachedAt: number }>();
const DAILY_TREND_TTL_MS = 5 * 60_000;

/**
 * The daily trend of a symbol on its own - no spot or levels needed - for
 * reading the broad market (the benchmark index) while evaluating a stock.
 * Null when the symbol or its history is missing.
 */
export async function getDailyTrend(symbol: string): Promise<TrendComponents | null> {
  const cached = dailyTrendCache.get(symbol);
  const now = Date.now();
  if (cached && now - cached.cachedAt < DAILY_TREND_TTL_MS) return cached.trend;

  try {
    const instrument = await instrumentRepository.findBySymbol(symbol);
    const from = new Date();
    from.setUTCDate(from.getUTCDate() - LONG_LOOKBACK_DAYS);
    const trend = instrument ? computeTrendComponents(toOhlc(await candleRepository.findRange(instrument.id, "day", from, new Date()))) : null;
    dailyTrendCache.set(symbol, { trend, cachedAt: now });
    return trend;
  } catch (error) {
    logger.warn({ error, symbol }, "Failed to compute daily trend");
    return null;
  }
}

export function clearTechnicalContextCache(): void {
  contextCache.clear();
  dailyTrendCache.clear();
}
