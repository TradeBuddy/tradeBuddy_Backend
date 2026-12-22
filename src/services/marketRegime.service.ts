import { env } from "../config/env.js";
import { impliedVolatility } from "../utils/blackScholes.js";
import { modelPricingInputs } from "./pricingInputs.js";
import { istDateKey } from "../utils/marketHours.js";
import { getFeatureWeight } from "./featureWeights.service.js";
import { liveOiStore } from "./oiState.service.js";
import { liveBarStore } from "./intradayBars.service.js";
import * as marketSnapshotRepository from "../repositories/marketSnapshot.repository.js";
import type { OiAnalysisDto } from "../models/oiState.model.js";
import { logger } from "../utils/logger.js";
import { NotFoundError } from "../utils/errors.js";
import type {
  DataQualityDto,
  IndiaVixDetailsDto,
  MarketCondition,
  MarketRegimeDto,
  MarketRegimeIndicators,
  MarketSentiment,
  TradingStatus,
  UnusualActivityDto,
} from "../models/marketRegime.model.js";
import type { OptionChainResponseDto } from "../models/optionChain.model.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import * as marketService from "./market.service.js";
import * as optionChainService from "./optionChain.service.js";
import * as intradayBaselineService from "./intradayBaseline.service.js";

const NEAR_ATM_BAND = 0.05; // within 5% of spot counts as "near the money"

// PRD §6 step 7 "detect unusual activity" thresholds - a v1 heuristic like
// classifyCondition's own hardcoded constants, not admin-tunable (yet): a
// strike needs real size (minOi) before its change-ratio is meaningful,
// otherwise a 50-lot strike swinging to 150 lots looks like a 200% surge
// off pure noise.
const UNUSUAL_ACTIVITY_MIN_OI = 500;
const UNUSUAL_ACTIVITY_MIN_CHANGE_RATIO = 0.4;
const UNUSUAL_ACTIVITY_MAX_RESULTS = 5;

/**
 * Same-day OI-surge scan across the whole chain (not just the legs a
 * strategy happens to pick) - the top few strikes whose |changeInOi| is a
 * large fraction of their own current OI, sorted by how large that surge
 * is. This is a real, data-derived detector, not a placeholder: it reuses
 * changeInOi that market.service.ts already computes per instrument
 * (session-open-OI baseline, see its computeChangeInOi), just aggregated
 * across the chain instead of per-leg.
 */
export function detectUnusualActivity(chain: OptionChainResponseDto): UnusualActivityDto[] {
  const candidates: UnusualActivityDto[] = [];

  for (const row of chain.rows) {
    for (const [optionType, leg] of [["CE", row.call], ["PE", row.put]] as const) {
      if (!leg || leg.oi === null || leg.changeInOi === null || leg.oi < UNUSUAL_ACTIVITY_MIN_OI) {
        continue;
      }

      const changeInOiRatio = Math.abs(leg.changeInOi) / Math.max(leg.oi, 1);
      if (changeInOiRatio < UNUSUAL_ACTIVITY_MIN_CHANGE_RATIO) {
        continue;
      }

      candidates.push({
        strike: row.strike,
        optionType,
        oi: leg.oi,
        changeInOi: leg.changeInOi,
        changeInOiRatio: Math.round(changeInOiRatio * 10000) / 10000,
      });
    }
  }

  return candidates.sort((a, b) => b.changeInOiRatio - a.changeInOiRatio).slice(0, UNUSUAL_ACTIVITY_MAX_RESULTS);
}

/**
 * PRD §7: Granular 7-level Direction Classifier
 * Maps price movement combined with Put/Call Ratio (PCR) into 7 distinct tiers.
 */
export function classifySentiment(
  priceChangePercent: number | null,
  putCallRatio: number | null,
  /** Overnight gap vs previous close, %. A held gap is directional information the intraday change alone can't see. */
  gapPercent: number | null = null,
  /**
   * Whether PCR may shift the tier. False unless the PCR feature has a KEEP
   * verdict from out-of-sample validation (featureWeights.service) - a
   * conventional reading is not evidence (audit OI-5).
   */
  usePcr = false
): MarketSentiment {
  if (priceChangePercent === null || !Number.isFinite(priceChangePercent)) {
    return "NEUTRAL";
  }

  if (!usePcr) {
    const gap = gapPercent !== null && Number.isFinite(gapPercent) ? gapPercent : null;
    if (gap !== null && Math.abs(priceChangePercent) < 0.08) {
      if (gap >= 0.5) return "MILD_BULLISH";
      if (gap <= -0.5) return "MILD_BEARISH";
    }
    if (priceChangePercent >= 0.6) return "STRONG_BULLISH";
    if (priceChangePercent >= 0.3) return "BULLISH";
    if (priceChangePercent >= 0.08) return "MILD_BULLISH";
    if (priceChangePercent <= -0.6) return "STRONG_BEARISH";
    if (priceChangePercent <= -0.3) return "BEARISH";
    if (priceChangePercent <= -0.08) return "MILD_BEARISH";
    return "NEUTRAL";
  }

  const pcr = putCallRatio !== null && Number.isFinite(putCallRatio) ? putCallRatio : 1.0;

  // A significant gap that has held (intraday change flat, not retracing
  // against it) keeps a mild bias in the gap's direction. A gap being faded
  // (intraday move against it) falls through to the intraday read below.
  const GAP_THRESHOLD = 0.5;
  const HOLD_BAND = 0.08;
  if (gapPercent !== null && Number.isFinite(gapPercent) && Math.abs(priceChangePercent) < HOLD_BAND) {
    if (gapPercent >= GAP_THRESHOLD) return "MILD_BULLISH";
    if (gapPercent <= -GAP_THRESHOLD) return "MILD_BEARISH";
  }

  // Strong Bullish: strong price rally (>= 0.8%) or solid gain (>= 0.5%) with heavy put support (low PCR / put writing)
  if (priceChangePercent >= 0.8 || (priceChangePercent >= 0.45 && pcr <= 0.85)) {
    return "STRONG_BULLISH";
  }

  // Bullish: clear upward movement with healthy confirmation
  if (priceChangePercent >= 0.3 && pcr <= 1.15) {
    return "BULLISH";
  }

  // Mild Bullish: slight upward drift
  if (priceChangePercent >= 0.08 && pcr <= 1.25) {
    return "MILD_BULLISH";
  }

  // Strong Bearish: sharp selloff (<= -0.8%) or solid decline (<= -0.45%) with heavy call writing
  if (priceChangePercent <= -0.8 || (priceChangePercent <= -0.45 && pcr >= 1.25)) {
    return "STRONG_BEARISH";
  }

  // Bearish: clear downward move with call resistance
  if (priceChangePercent <= -0.3 && pcr >= 0.85) {
    return "BEARISH";
  }

  // Mild Bearish: slight downward drift
  if (priceChangePercent <= -0.08 && pcr >= 0.75) {
    return "MILD_BEARISH";
  }

  return "NEUTRAL";
}

/**
 * PRD §7: Market Regime Classifier
 * Classifies market behavior into 9 regimes including Volatility Expansion & Compression.
 */
export function classifyCondition(
  indicators: MarketRegimeIndicators,
  vixDetails?: IndiaVixDetailsDto | null,
  vixHighThreshold = 20.0,
  vixLowThreshold = 12.0
): MarketCondition {
  const { dayRangePercent, priceChangePercent, ltp, dayHigh, dayLow, indiaVix, averageIv } =
    indicators;

  if (dayRangePercent === null) {
    return "UNCERTAIN";
  }

  const nearHigh = dayHigh !== null && ltp >= dayHigh * 0.999;
  const nearLow = dayLow !== null && ltp <= dayLow * 1.001;

  // Breakout: near day high/low with wide realized intraday expansion,
  // confirmed by participation vs the same time of day in past sessions
  // (relative volume, or relative range for indices). An expansion on
  // below-normal participation isn't treated as a confirmed breakout.
  const participation = indicators.relativeVolume ?? indicators.relativeRange ?? null;
  if ((nearHigh || nearLow) && dayRangePercent > 1.0 && (participation === null || participation >= 1)) {
    return "BREAKOUT";
  }

  // Rolling window (live 1-minute bars): a break out of a recent
  // consolidation box is a breakout even without a new day high, provided
  // price is actually moving and participation isn't collapsing (DYN-2).
  const intraday = indicators.intraday;
  if (intraday?.boxBreak && Math.abs(intraday.velocityPctPerMin ?? 0) >= 0.01 && (intraday.volumeSurge === null || intraday.volumeSurge >= 1.2)) {
    return "BREAKOUT";
  }

  // Volatility Expansion: Rapid dynamic VIX expansion (>= +4%) or high IV with expanding range
  const vixChangePct = vixDetails?.changePercent ?? null;
  if ((vixChangePct !== null && vixChangePct >= 4.0) || (vixDetails?.isSpike ?? false) || (averageIv !== null && averageIv > 0.35 && dayRangePercent > 1.2)) {
    return "VOLATILITY_EXPANSION";
  }

  // Volatility Compression: Dynamic VIX contraction (<= -3%)
  if (vixChangePct !== null && vixChangePct <= -3.0) {
    return "VOLATILITY_COMPRESSION";
  }

  // High Volatility: Elevated absolute VIX (admin-configurable, default >= 20.0)
  if (indiaVix !== null && indiaVix >= vixHighThreshold) {
    return "HIGH_VOLATILITY";
  }

  // Low Volatility: Low absolute VIX (admin-configurable, default <= 12.0) with narrow range
  if (indiaVix !== null && indiaVix <= vixLowThreshold && dayRangePercent < 0.5) {
    return "LOW_VOLATILITY";
  }

  // Event Driven: High IV without realized directional price expansion
  if (averageIv !== null && averageIv > 0.35 && Math.abs(priceChangePercent ?? 0) < 0.3) {
    return "EVENT_DRIVEN";
  }

  // A live consolidation over the last half hour is the CURRENT regime,
  // whatever the morning did (DYN-1).
  if (intraday?.consolidating) {
    return "RANGE_BOUND";
  }

  // Trending: Sustained directional move with wide daily range
  if (Math.abs(priceChangePercent ?? 0) > 0.5 && dayRangePercent > 0.8) {
    return "TRENDING";
  }

  // Range Bound: Tightly compressed daily range without directional bias
  if (dayRangePercent < 0.5) {
    return "RANGE_BOUND";
  }

  return "UNCERTAIN";
}

/**
 * The expiry the regime reads IV/PCR from and the engine builds new trades
 * on: the nearest one - except on its own expiry day, when it rolls to the
 * next. With hours left, an expiring option's implied vol is dominated by
 * quote noise (half a rupee of spread over T -> 0) and climbs all session:
 * a 22%-vol stock read ~36% at the open and ~65% by 14:00. That figure
 * then flowed into IV/RV, forecast vol and every next-month trade's
 * expected move (x days of THAT vol), so on expiry days nearly every setup
 * failed "strike too close" / "doesn't beat costs" and the radar went empty.
 * Falls back to the nearest when no later expiry is known. Expiry-day
 * revalidation of positions (server.ts §50) reads expiries directly and is
 * unaffected.
 */
export function analysisExpiry(expiries: readonly string[], now: Date = new Date()): string | null {
  const today = istDateKey(now);
  return expiries.find((expiry) => expiry.slice(0, 10) > today) ?? expiries[0] ?? null;
}

/**
 * Cross-checks every leg's feed IV against the IV implied by its own price
 * (audit fix 29 - never trust the units or the value blindly):
 * - feed IV missing -> use the implied IV;
 * - feed IV off by ~100x (percent vs decimal) -> rescale it;
 * - feed IV otherwise more than 50% away from implied -> use implied.
 * Mutates the chain in place; returns how many legs were corrected.
 */
export function reconcileChainIv(chain: OptionChainResponseDto, spot: number, expiry: string, now = Date.now()): number {
  const timeYears = (new Date(`${expiry.slice(0, 10)}T10:00:00.000Z`).getTime() - now) / (365 * 86_400_000);
  if (!(timeYears > 0) || !(spot > 0)) return 0;
  // Same r and q as the pricing that later uses this IV - an IV backed out with q = 0 and re-priced with q > 0 is biased.
  const pi = modelPricingInputs(chain.underlyingSymbol, now, timeYears);
  let corrected = 0;

  for (const row of chain.rows) {
    for (const [optionType, leg] of [["CE", row.call], ["PE", row.put]] as const) {
      if (!leg) continue;
      const price = leg.bid && leg.ask && leg.ask >= leg.bid ? (leg.bid + leg.ask) / 2 : leg.ltp;
      const implied = impliedVolatility(price, { optionType, spot, strike: row.strike, timeYears, rate: pi.rate, dividendYield: pi.dividendYield });
      const feed = leg.iv;

      if (implied === null) {
        leg.ivSource = feed ? "FEED" : undefined;
        continue;
      }
      const rounded = Math.round(implied * 10000) / 10000;
      if (!feed) {
        leg.iv = rounded;
        leg.ivSource = "IMPLIED";
        corrected++;
      } else if (Math.abs(feed / 100 / implied - 1) < 0.25 && Math.abs(feed / implied - 1) > 0.5) {
        leg.iv = Math.round((feed / 100) * 10000) / 10000;
        leg.ivSource = "FEED";
        corrected++;
      } else if (Math.abs(feed / implied - 1) > 0.5) {
        leg.iv = rounded;
        leg.ivSource = "IMPLIED";
        corrected++;
      } else {
        leg.ivSource = "FEED";
      }
    }
  }
  return corrected;
}

const warmedChains = new Map<string, number>();
const WARM_RETRY_MS = 10 * 60_000;

/**
 * After a restart the tick-fed OI history is empty. Warm the contracts in
 * this chain from the stored per-minute snapshots (last 70 minutes) once,
 * so velocity/migration are available immediately instead of after 15
 * minutes of fresh ticks (audit §44).
 */
async function warmOiHistory(chain: OptionChainResponseDto): Promise<void> {
  const key = `${chain.underlyingSymbol}:${chain.expiry}`;
  const last = warmedChains.get(key);
  if (last !== undefined && Date.now() - last < WARM_RETRY_MS) return;
  warmedChains.set(key, Date.now());

  const legs = chain.rows.flatMap((row) => [row.call, row.put]).filter((leg): leg is NonNullable<typeof leg> => leg !== null);
  const cold = legs.filter((leg) => !liveOiStore.has(leg.instrumentKey));
  if (cold.length === 0) return;
  try {
    const instruments = await instrumentRepository.findByInstrumentKeys(cold.map((leg) => leg.instrumentKey));
    const keyById = new Map(instruments.map((instrument) => [instrument.id, instrument.instrumentKey]));
    const series = await marketSnapshotRepository.findMinuteSeries([...keyById.keys()], new Date(Date.now() - 70 * 60_000), new Date());
    for (const point of series.sort((a, b) => a.minute.getTime() - b.minute.getTime())) {
      const instrumentKey = keyById.get(point.instrumentId);
      if (instrumentKey && point.oi) liveOiStore.record(instrumentKey, { t: point.minute.getTime(), oi: point.oi, ltp: point.ltp, volume: point.volume });
    }
  } catch (error) {
    logger.warn({ error, chain: key }, "OI history warm-up failed - OI states build up from live ticks instead");
  }
}

export interface ChainAggregate {
  /** Put/call OI ratio over strikes within the expected move (at least ±2 strikes) - far-OTM lottery strikes excluded. */
  putCallRatio: number | null;
  averageIv: number | null;
  totalOptionVolume: number;
  totalOptionOi: number;
  oiFlowRatio: number | null;
  nearAtmLegs: number;
  freshNearAtmLegs: number;
  /** Legs whose OI was too old to include (audit OI-7). */
  staleOiLegs: number;
  /** Strike band the PCR / OI flow were measured over. */
  oiBand: { low: number; high: number } | null;
}

const ATM_IV_MIN_BAND = 0.01;
const ATM_IV_STEPS = 2;

/**
 * Half-width (points) of the strikes whose IV is the underlying's IV: two strike steps each side of spot, at least 1%
 * of spot. Wider is wrong: the day before expiry far strikes' IVs are noise (2 Nov 2026, NIFTY 3 Nov expiry: IVs up to
 * 208% within 5% of spot averaged to 30% vs 16% at the money), and that IV sizes every expected move - the proven
 * iron condor failed "expected move not contained" all day on a range nearly twice the real one. Pure.
 */
export function atmIvBand(strikes: number[], spot: number): number {
  const sorted = [...strikes].sort((a, b) => a - b);
  const gaps = sorted.slice(1).map((strike, i) => strike - sorted[i]).filter((gap) => gap > 0).sort((a, b) => a - b);
  const step = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0;
  return Math.max(spot * ATM_IV_MIN_BAND, ATM_IV_STEPS * step);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Chain-level aggregates (audit OI-5, OI-7):
 * - only legs whose OI is itself fresh count toward OI figures - a
 *   days-old database fallback never mixes into a live ratio;
 * - PCR and OI flow are measured over strikes within the expected move
 *   (from near-ATM IV), not the whole chain's far-OTM strikes;
 * - changes with an UNKNOWN baseline are skipped, not counted as 0.
 */
export function aggregateChain(chain: OptionChainResponseDto, spot: number, expiry: string, now = Date.now()): ChainAggregate {
  const isFresh = (timestamp: string | undefined) => timestamp !== undefined && now - new Date(timestamp).getTime() <= env.market.optionMaxAgeMs;
  // ATM IV band: the strikes nearest the money (2 strike steps each side, at least 1% of spot) - see atmIvBand.
  const ivBand = atmIvBand(chain.rows.map((row) => row.strike), spot);
  const nearAtmIvs: number[] = [];
  let nearAtmLegs = 0;
  let freshNearAtmLegs = 0;
  let totalVolume = 0;
  let totalOi = 0;

  for (const row of chain.rows) {
    const nearAtm = Math.abs(row.strike - spot) / spot <= NEAR_ATM_BAND;
    for (const leg of [row.call, row.put]) {
      if (!leg) continue;
      totalVolume += leg.volume ?? 0;
      if (leg.oi !== null && isFresh(leg.oiTimestamp ?? leg.timestamp)) totalOi += leg.oi;
      if (nearAtm) {
        nearAtmLegs++;
        if (isFresh(leg.quoteTimestamp ?? leg.timestamp)) freshNearAtmLegs++;
        if (leg.iv && Math.abs(row.strike - spot) <= ivBand) nearAtmIvs.push(leg.iv);
      }
    }
  }

  const averageIv = nearAtmIvs.length > 0 ? Math.round(median(nearAtmIvs) * 10000) / 10000 : null;
  const days = (new Date(`${expiry.slice(0, 10)}T10:00:00.000Z`).getTime() - now) / 86_400_000;
  const strikes = chain.rows.map((row) => row.strike);
  // At least two TYPICAL strike steps each side (median gap, so a sparse or
  // irregular chain can't stretch the band out to far-OTM strikes).
  const gaps = strikes.slice(1).map((strike, i) => strike - strikes[i]).filter((gap) => gap > 0).sort((x, y) => x - y);
  const step = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0;
  const halfWidth = Math.max(averageIv && days > 0 ? spot * averageIv * Math.sqrt(days / 365) : spot * NEAR_ATM_BAND, 2 * step);
  const low = spot - halfWidth;
  const high = spot + halfWidth;

  let callOi = 0;
  let putOi = 0;
  let callAdded = 0;
  let putAdded = 0;
  let staleOiLegs = 0;
  for (const row of chain.rows) {
    if (row.strike < low || row.strike > high) continue;
    for (const [type, leg] of [["CE", row.call], ["PE", row.put]] as const) {
      if (!leg || leg.oi === null) continue;
      if (!isFresh(leg.oiTimestamp ?? leg.timestamp)) {
        staleOiLegs++;
        continue;
      }
      if (type === "CE") callOi += leg.oi;
      else putOi += leg.oi;
      if (leg.changeInOi !== null && leg.changeInOiSource !== "UNKNOWN") {
        if (type === "CE") callAdded += leg.changeInOi;
        else putAdded += leg.changeInOi;
      }
    }
  }
  const flowDenominator = Math.abs(putAdded) + Math.abs(callAdded);

  return {
    putCallRatio: callOi > 0 ? Math.round((putOi / callOi) * 100) / 100 : null,
    averageIv,
    totalOptionVolume: totalVolume,
    totalOptionOi: totalOi,
    oiFlowRatio: flowDenominator > 0 ? Math.round(((putAdded - callAdded) / flowDenominator) * 1000) / 1000 : null,
    nearAtmLegs,
    freshNearAtmLegs,
    staleOiLegs,
    oiBand: chain.rows.length ? { low: Math.round(low * 100) / 100, high: Math.round(high * 100) / 100 } : null,
  };
}

export interface DataQualityInputs {
  feedConnected: boolean;
  dataTimestamp: Date | null;
  vixAgeMs: number | null;
  nearAtmLegs: number;
  freshNearAtmLegs: number;
  hasIv: boolean;
  hasDayOhlc: boolean;
  hasPcr: boolean;
  tradingStatus?: TradingStatus;
  now?: number;
}

/**
 * Data-quality model (rulebook Part 5). A disconnected feed or a stale
 * underlying price is disqualifying (STALE, score 0). Everything else
 * degrades the score, which then scales every opportunity's confidence -
 * data quality can only ever lower confidence, never raise it.
 */
export function computeDataQuality(inputs: DataQualityInputs): DataQualityDto {
  const now = inputs.now ?? Date.now();
  const issues: string[] = [];
  const underlyingAgeMs = inputs.dataTimestamp ? now - inputs.dataTimestamp.getTime() : null;
  const freshOptionLegRatio = inputs.nearAtmLegs > 0 ? inputs.freshNearAtmLegs / inputs.nearAtmLegs : null;
  const base = {
    tradingStatus: inputs.tradingStatus,
    feedConnected: inputs.feedConnected,
    dataTimestamp: inputs.dataTimestamp?.toISOString() ?? null,
    underlyingAgeMs,
    vixAgeMs: inputs.vixAgeMs,
    freshOptionLegRatio: freshOptionLegRatio === null ? null : Math.round(freshOptionLegRatio * 100) / 100,
  };

  if (!inputs.feedConnected) issues.push("Live market feed is disconnected");
  if (underlyingAgeMs === null || !(underlyingAgeMs <= env.market.underlyingMaxAgeMs)) {
    issues.push(`Underlying price is stale (${underlyingAgeMs === null ? "no timestamp" : `${Math.round(underlyingAgeMs / 1000)}s old`})`);
  }
  if (inputs.tradingStatus === "HALTED") issues.push("Underlying appears halted (no prints while the rest of the market trades)");
  if (inputs.tradingStatus === "UPPER_CIRCUIT" || inputs.tradingStatus === "LOWER_CIRCUIT") {
    issues.push(`Underlying is at its ${inputs.tradingStatus === "UPPER_CIRCUIT" ? "upper" : "lower"} circuit limit`);
  }
  if (issues.length > 0) {
    return { ...base, score: 0, status: "STALE", tradingStatus: inputs.tradingStatus, issues };
  }

  let score = 1;
  if (inputs.vixAgeMs === null || inputs.vixAgeMs > env.market.vixMaxAgeMs) {
    score -= 0.1;
    issues.push("India VIX unavailable or stale");
  }
  if (freshOptionLegRatio === null) {
    score -= 0.4;
    issues.push("No near-the-money option quotes");
  } else if (freshOptionLegRatio < 0.8) {
    score -= Math.min(0.4, (0.8 - freshOptionLegRatio) * 0.5);
    issues.push(`Only ${Math.round(freshOptionLegRatio * 100)}% of near-the-money option quotes are fresh`);
  }
  if (!inputs.hasIv) {
    score -= 0.2;
    issues.push("Implied volatility unavailable");
  }
  if (!inputs.hasDayOhlc) {
    score -= 0.2;
    issues.push("Day open/high/low unavailable");
  }
  if (!inputs.hasPcr) {
    score -= 0.05;
    issues.push("Put/call OI unavailable");
  }

  score = Math.max(0, Math.round(score * 100) / 100);
  return { ...base, score, status: score >= 0.85 ? "GOOD" : score >= env.market.minDataQuality ? "DEGRADED" : "POOR", issues };
}

const MARKET_INDEX_SYMBOL = "NIFTY";
let cachedIndexInstrument: { instrumentKey: string } | null | undefined;
let indexInstrumentCachedAt = 0;

/** NIFTY's intraday % change from its live tick - null when it isn't fresh. */
async function getMarketIndexChangePercent(): Promise<number | null> {
  const now = Date.now();
  if (cachedIndexInstrument === undefined || now - indexInstrumentCachedAt >= VIX_INSTRUMENT_CACHE_TTL_MS) {
    cachedIndexInstrument = await instrumentRepository.findBySymbol(MARKET_INDEX_SYMBOL);
    indexInstrumentCachedAt = now;
  }
  if (!cachedIndexInstrument) return null;
  const tick = marketService.getCurrentTick(cachedIndexInstrument.instrumentKey);
  if (!tick?.dayOpen || now - new Date(tick.capturedAt).getTime() > env.market.underlyingMaxAgeMs) return null;
  return Math.round(((tick.ltp - tick.dayOpen) / tick.dayOpen) * 10000) / 100;
}

// getIndiaVixDetails runs once per tracked symbol on every radar scan (it's
// called from getMarketRegimeWithChain for every symbol, not just VIX
// itself), so without this it re-queries the same near-static instrument
// row 50+ times a scan. Instrument rows only change via the daily
// instrument-master resync, so a short TTL is purely a cache, not a
// staleness risk.
let cachedVixInstrument: { instrumentKey: string } | null | undefined;
let vixInstrumentCachedAt = 0;
const VIX_INSTRUMENT_CACHE_TTL_MS = 60_000;

async function findVixInstrumentCached(): Promise<{ instrumentKey: string } | null> {
  const now = Date.now();
  if (cachedVixInstrument !== undefined && now - vixInstrumentCachedAt < VIX_INSTRUMENT_CACHE_TTL_MS) {
    return cachedVixInstrument;
  }

  const instrument = await instrumentRepository.findBySymbol("INDIA VIX");
  cachedVixInstrument = instrument;
  vixInstrumentCachedAt = now;
  return instrument;
}

/**
 * A VIX spike is fear rising: up 5%+ on the day, or at a level (22+) where swings are already large. A falling VIX
 * is volatility easing - never a spike (counting it as one put the radar into caution mode on calm days).
 */
export function isVixSpike(current: number, changePercent: number | null): boolean {
  return (changePercent !== null && changePercent >= 5.0) || current >= 22.0;
}

/**
 * PRD §13: India VIX Engine
 * Ingests live VIX ticks, calculates intraday % changes, short-term trends, and plain-English retail commentary.
 */
export async function getIndiaVixDetails(
  vixHighThreshold = 20.0,
  vixLowThreshold = 12.5
): Promise<IndiaVixDetailsDto | null> {
  const vixInstrument = await findVixInstrumentCached();

  if (!vixInstrument) {
    return null;
  }

  const tick = marketService.getCurrentTick(vixInstrument.instrumentKey);
  if (!tick) {
    return null;
  }

  // A frozen VIX print must not drive regime/volatility decisions.
  const vixAgeMs = Date.now() - new Date(tick.capturedAt).getTime();
  if (!(vixAgeMs <= env.market.vixMaxAgeMs)) {
    return null;
  }

  const current = tick.ltp;
  const dayOpen = tick.dayOpen ?? null;
  const dayHigh = tick.dayHigh ?? null;
  const dayLow = tick.dayLow ?? null;

  const change = dayOpen !== null ? Math.round((current - dayOpen) * 100) / 100 : null;
  const changePercent = dayOpen !== null && dayOpen > 0 ? Math.round(((current - dayOpen) / dayOpen) * 10000) / 100 : null;

  const isSpike = isVixSpike(current, changePercent);

  // Trend determination
  const trend: "RISING" | "FALLING" | "STABLE" =
    changePercent !== null && changePercent >= 1.5
      ? "RISING"
      : changePercent !== null && changePercent <= -1.5
      ? "FALLING"
      : "STABLE";

  // Volatility Regime
  let regime: "HIGH_VOLATILITY" | "MODERATE_VOLATILITY" | "LOW_VOLATILITY" | "VOLATILITY_EXPANSION" | "VOLATILITY_COMPRESSION" = "MODERATE_VOLATILITY";

  if (changePercent !== null && changePercent >= 5.0) {
    regime = "VOLATILITY_EXPANSION";
  } else if (changePercent !== null && changePercent <= -4.0) {
    regime = "VOLATILITY_COMPRESSION";
  } else if (current >= vixHighThreshold) {
    regime = "HIGH_VOLATILITY";
  } else if (current <= vixLowThreshold) {
    regime = "LOW_VOLATILITY";
  }

  // Plain language commentary
  let commentary = "";
  const sign = changePercent !== null && changePercent > 0 ? "+" : "";
  const changeStr = changePercent !== null ? ` (${sign}${changePercent.toFixed(1)}%)` : "";

  if (regime === "VOLATILITY_EXPANSION" || (changePercent !== null && changePercent >= 4.0)) {
    commentary = `India VIX is ${current.toFixed(1)}${changeStr} ↑. Volatility is expanding rapidly; option premiums may become expensive and market swings may widen.`;
  } else if (regime === "VOLATILITY_COMPRESSION" || (changePercent !== null && changePercent <= -3.0)) {
    commentary = `India VIX is ${current.toFixed(1)}${changeStr} ↓. Volatility is contracting; premium decay is accelerating and range-bound structures are favored.`;
  } else if (regime === "HIGH_VOLATILITY") {
    commentary = `India VIX is elevated at ${current.toFixed(1)}. Market uncertainty is high; defined-risk debit or credit spreads are recommended over outright buying.`;
  } else if (regime === "LOW_VOLATILITY") {
    commentary = `India VIX is low at ${current.toFixed(1)}. Market volatility is muted; premiums are cheap and breakout opportunities should be monitored.`;
  } else {
    commentary = `India VIX is stable at ${current.toFixed(1)}${changeStr}. Volatility environment is moderate with normal market conditions.`;
  }

  return {
    current,
    dayOpen,
    dayHigh,
    dayLow,
    change,
    changePercent,
    trend,
    regime,
    isSpike,
    commentary,
  };
}

/**
 * §28: vixHighThreshold/vixLowThreshold are the admin-tunable HIGH/LOW_VOLATILITY
 * regime boundary. Accepted as parameters rather than fetched here - this is
 * called once per tracked symbol on every 3-second radar scan tick, so a
 * config lookup on this hot path (even a cached one) measurably added to
 * Postgres connection-pool pressure. Callers that already have the active
 * config (strategy.service.ts's findOpportunity) pass it through; others get
 * the same defaults this file used to hardcode.
 *
 * Also returns the option chain it fetched to compute PCR/avg IV -
 * findOpportunity needs that same chain to build strategy legs, and used to
 * re-fetch it from scratch right after this returned, doubling the DB cost
 * of every regime lookup. getMarketRegime (below) is the same computation
 * for callers that only want the regime.
 */
export async function getMarketRegimeWithChain(
  underlyingSymbol: string,
  vixHighThreshold = 20.0,
  vixLowThreshold = 12.0
): Promise<{ regime: MarketRegimeDto; chain: OptionChainResponseDto | null }> {
  try {
    const instrument = await instrumentRepository.findBySymbol(underlyingSymbol);

    if (!instrument) {
      throw new NotFoundError(`Instrument '${underlyingSymbol}' not found`);
    }

    const tick = marketService.getCurrentTick(instrument.instrumentKey);

    if (!tick) {
      throw new NotFoundError(`No live market data available yet for '${underlyingSymbol}'`);
    }

    const [expiries, vixDetails] = await Promise.all([
      optionChainService.getExpiries(underlyingSymbol),
      getIndiaVixDetails(vixHighThreshold, vixLowThreshold),
    ]);

    const indiaVix = vixDetails?.current ?? null;
    const nearestExpiry = analysisExpiry(expiries);

    let putCallRatio: number | null = null;
    let averageIv: number | null = null;
    let totalOptionVolume: number | null = null;
    let totalOptionOi: number | null = null;
    let chain: OptionChainResponseDto | null = null;
    let oiFlowRatio: number | null = null;
    let nearAtmLegs = 0;
    let freshNearAtmLegs = 0;
    let staleOiLegs = 0;
    let oiAnalysis: OiAnalysisDto | null = null;

    if (nearestExpiry) {
      chain = await optionChainService.getOptionChain({
        underlyingSymbol,
        expiry: nearestExpiry,
      });
      reconcileChainIv(chain, tick.ltp, nearestExpiry);
      await warmOiHistory(chain);

      const aggregate = aggregateChain(chain, tick.ltp, nearestExpiry);
      putCallRatio = aggregate.putCallRatio;
      averageIv = aggregate.averageIv;
      totalOptionVolume = aggregate.totalOptionVolume;
      totalOptionOi = aggregate.totalOptionOi;
      oiFlowRatio = aggregate.oiFlowRatio;
      nearAtmLegs = aggregate.nearAtmLegs;
      freshNearAtmLegs = aggregate.freshNearAtmLegs;
      staleOiLegs = aggregate.staleOiLegs;
      const days = (new Date(`${nearestExpiry}T10:00:00.000Z`).getTime() - Date.now()) / 86_400_000;
      const halfWidth = aggregate.averageIv && days > 0 ? tick.ltp * aggregate.averageIv * Math.sqrt(days / 365) : null;
      oiAnalysis = liveOiStore.analyzeChain(chain, tick.ltp, halfWidth, days, Date.now());
      // Unusual per-strike OI surges feed the analysis' conflicts instead of only an alert.
      for (const activity of detectUnusualActivity(chain)) {
        oiAnalysis.conflicts.push(`Unusual OI surge at ${activity.strike} ${activity.optionType} (${Math.round(activity.changeInOiRatio * 100)}% of its OI today)`);
      }
    }

    const priceChangePercent = tick.dayOpen ? Math.round((((tick.ltp - tick.dayOpen) / tick.dayOpen) * 100) * 100) / 100 : null;
    const dayRangePercent =
      tick.dayOpen && tick.dayHigh != null && tick.dayLow != null
        ? Math.round((((tick.dayHigh - tick.dayLow) / tick.dayOpen) * 100) * 100) / 100
        : null;
    const prevClose = tick.prevClose ?? null;
    const gapPercent = prevClose && tick.dayOpen ? Math.round(((tick.dayOpen - prevClose) / prevClose) * 10000) / 100 : null;

    const round2 = (value: number) => Math.round(value * 100) / 100;
    const baseline = await intradayBaselineService.getIntradayBaseline(instrument.id);
    const relativeVolume = tick.volume && baseline.cumulativeVolume ? round2(tick.volume / baseline.cumulativeVolume) : null;
    const relativeRange = dayRangePercent !== null && baseline.rangePercent ? round2(dayRangePercent / baseline.rangePercent) : null;
    const vwap = tick.vwap ?? null;
    const vwapDeviationPercent = vwap ? round2(((tick.ltp - vwap) / vwap) * 100) : null;
    const bookTotal = (tick.totalBuyQty ?? 0) + (tick.totalSellQty ?? 0);
    const bookImbalance = bookTotal > 0 ? round2(((tick.totalBuyQty ?? 0) - (tick.totalSellQty ?? 0)) / bookTotal) : null;
    const tradingStatus = marketService.getTradingStatus(instrument.instrumentKey);
    const marketChangePercent = underlyingSymbol === MARKET_INDEX_SYMBOL ? null : await getMarketIndexChangePercent();

    const vixInstrument = await findVixInstrumentCached();
    const dataQuality = computeDataQuality({
      tradingStatus,
      feedConnected: marketService.getFeedStatus().connected,
      dataTimestamp: new Date(tick.capturedAt),
      vixAgeMs: vixInstrument ? marketService.getTickAgeMs(vixInstrument.instrumentKey) : null,
      nearAtmLegs,
      freshNearAtmLegs,
      hasIv: averageIv !== null,
      hasDayOhlc: dayRangePercent !== null,
      hasPcr: putCallRatio !== null,
    });

    const indicators: MarketRegimeIndicators = {
      ltp: tick.ltp,
      dayOpen: tick.dayOpen ?? null,
      dayHigh: tick.dayHigh ?? null,
      dayLow: tick.dayLow ?? null,
      priceChangePercent,
      dayRangePercent,
      putCallRatio,
      averageIv,
      indiaVix,
      vixDetails,
      totalOptionVolume,
      totalOptionOi,
      nearestExpiry,
      prevClose,
      gapPercent,
      oiFlowRatio,
      vwap,
      vwapDeviationPercent,
      relativeVolume,
      relativeRange,
      bookImbalance,
      marketChangePercent,
      staleOiLegs,
      intraday: liveBarStore.state(instrument.instrumentKey, Date.now()),
    };

    const sentiment = classifySentiment(priceChangePercent, putCallRatio, gapPercent, getFeatureWeight("PCR") > 0);
    // Never classify a tradable regime from stale inputs - the read stays
    // informational (sentiment, indicators) but the condition is UNCERTAIN.
    const condition = dataQuality.status === "STALE" ? "UNCERTAIN" : classifyCondition(indicators, vixDetails, vixHighThreshold, vixLowThreshold);
    const unusualActivity = chain ? detectUnusualActivity(chain) : [];

    return {
      regime: {
        underlyingSymbol,
        sentiment,
        condition,
        indicators,
        dataQuality,
        oiAnalysis,
        vixDetails,
        unusualActivity,
        computedAt: new Date().toISOString(),
      },
      chain,
    };
  } catch (error) {
    // No live price yet (or an unknown symbol) is expected - the radar asks for every symbol on every scan, so logging
    // it as an error with a stack flooded the log while the feed was down. The caller decides what to tell the user.
    if (error instanceof NotFoundError) logger.debug({ underlyingSymbol, reason: error.message }, "Market regime not available");
    else logger.error({ error, underlyingSymbol }, "Failed to compute market regime");
    throw error;
  }
}

export async function getMarketRegime(
  underlyingSymbol: string,
  vixHighThreshold = 20.0,
  vixLowThreshold = 12.0
): Promise<MarketRegimeDto> {
  const { regime } = await getMarketRegimeWithChain(underlyingSymbol, vixHighThreshold, vixLowThreshold);
  return regime;
}

