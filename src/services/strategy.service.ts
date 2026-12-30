import type { TraderType, User } from "@prisma/client";
import { eventAffects } from "./eventScope.js";
import { lowGradeHold, opportunityGrade } from "./opportunityGrade.js";
import { rememberPrediction } from "./predictionCache.js";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { getSessionPhase } from "../utils/marketHours.js";
import { NotFoundError } from "../utils/errors.js";
import type { MarketCondition, MarketRegimeDto, MarketSentiment } from "../models/marketRegime.model.js";
import type { PredictionDto } from "../models/prediction.model.js";
import type {
  OpportunityResponseDto,
  PayoffDto,
  RejectedStrategyDto,
  ScoredOpportunityDto,
  StrategyLegDto,
  StrategyType,
  SupportResistanceDto,
} from "../models/strategy.model.js";
import type { TechnicalContextDto } from "../models/technicalContext.model.js";
import * as marketRegimeService from "./marketRegime.service.js";
import * as optionChainService from "./optionChain.service.js";
import * as userRepository from "../repositories/user.repository.js";
import * as marketEventRepository from "../repositories/marketEvent.repository.js";
import * as strategyConfigService from "./strategyConfig.service.js";
import * as technicalContextService from "./technicalContext.service.js";
import * as performanceAnalyticsService from "./performanceAnalytics.service.js";
import * as portfolioRiskService from "./portfolioRisk.service.js";
import * as similarCasesService from "./similarCases.service.js";
import { getSafeModePolicy } from "./safeMode.service.js";
import { getFeatureWeight } from "./featureWeights.service.js";
import { getSectorRead } from "./sector.service.js";
import { keyForUnderlyingSymbol, setKnownLevels } from "./instrumentRegistry.js";
import { aiReview, headlinesFor } from "./aiSignalReview.service.js";
import { getActiveNews, getRecentNews } from "./news.service.js";
import { activeWorldShock, shockText } from "./worldNews.service.js";
import { isCandidate, liveDirectionTracker } from "./directionTracker.service.js";
import { assessSignals, opportunityQuality, radarDecision, type RejectionCategory, type SignalAssessmentDto } from "./signalAssessment.service.js";
import { computePayoff, computeStressTest, estimateTransactionCost, evaluatePnLAtPrice, type StressTestDto } from "./payoff.service.js";
import type { OptionChainRowDto } from "../models/optionChain.model.js";
import {
  BEAR_STATES,
  BULL_STATES,
  candidatesForState,
  classifyMarketState,
  computeVolatilityState,
  detectStructure,
  directionalState,
  regimeLabel,
  rememberMarketState,
  type MarketStateDto,
  type RegimeState,
  type TrendComponents,
} from "./marketState.service.js";
import { entryShortDelta, SHORT_DELTA_CLEAR, SHORT_DELTA_EXIT } from "./lockedTradeRules.js";
import { buildExitPlan, confidenceLevels, evaluateStrategyGates, parityCheck, perTradeLossLimit, type EventMoveDto } from "./strategyGates.js";
import { categoryForCode, otherRejectionsNote, type ReasonCode, type RecommendationState } from "./reasonCodes.js";
import { getEventMove } from "./eventMove.service.js";
import { checkFuturesAgainstSpot } from "./futuresCheck.service.js";
import { evaluateRiskBudget } from "./riskBudget.js";
import * as marketService from "./market.service.js";
import { evaluateEquitySetup } from "./equitySetup.js";
import { marketAbove200, relativeStrength, trendTemplate } from "./swingRules.js";
import { assignSetupRoles, capitalRiskLimits, entryTriggerFor, opportunityRadarStatus, overallStatusWithEquity, positionSizingFor, radarStatusFor, restrictionFor } from "./radarOutput.js";
import { chooseStructure, compareOpportunities, computeExpectedEdge, rankOpportunities, structureKeyFor, type EdgeHorizon, type ExpectedEdgeDto, type Incumbents } from "./opportunityRanking.js";
import { isSchemaCurrent } from "./schemaState.js";
import { liveBarStore } from "./intradayBars.service.js";
import * as trackedTradeRepository from "../repositories/trackedTrade.repository.js";
import { scoreOpportunity } from "./scoring.service.js";
import { applyScoreMode, scoreStatus, statusCutoffs } from "./optionsScoreMode.js";
import { candidateBreaches, stressFromScenarios, viewPositionFromTrade } from "./portfolioView.js";
import { optionsValidation, validationGateMode, validationHold, validationLabel } from "./validationGate.js";
import { TODAY_QUOTE_MAX_AGE_MS, optionTodayKey, optionTodayLegs, todayCheck } from "./todayGate.js";
import { getCurrentTick, isTickStale } from "./market.service.js";
import { OPEN_STATUSES } from "../repositories/trackedTrade.repository.js";
import { predict } from "./predictionEngine.service.js";
import { buildAdvice } from "./advice.service.js";
import { STRATEGY_CATALOG, STRATEGY_LABELS, isShortVolatility, poorlyBounded, strategyBias } from "./strategyCatalog.js";
import { getRealEvidenceFor, getVerdictFor, horizonForTraderType, provenStrategiesFor, scopeOf } from "./strategyEvidence.service.js";
import { parseStrategyPolicy, policyBlock } from "./optionsEvidencePolicy.js";
import { bestFitFor, playbookFor } from "./strategyPlaybook.js";
import { istTimeOn } from "./planClock.js";
import { TRADER_RULES, traderExpiryBlockReason, traderStrategyBlockReason } from "./traderProfile.js";
import { firstExpiryOf, holdingBlockReason, holdingHorizon, holdingOutlook } from "./holdingOutlook.js";
import {
  buildLegsForStrategy,
  findAtmIndex,
  getOffsetCandidates,
  levelStepsFor,
  offsetForDelta,
  strikeStepNear,
  type BackMonthChain,
  type LiquidityFilters,
} from "./strategyLegs.js";

export { STRATEGY_LABELS };

/** The broad market a stock's setup is read against (rulebook §2); indices are their own market. */
const BENCHMARK_INDEX = "NIFTY";
const INDEX_UNDERLYINGS = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX", "NIFTYNXT50"]);
const BULL_TRENDS: RegimeState[] = ["BULL", "STRONG_BULL"];
/** A peer group's median move at least this large (%) against a directional setup is a conflict penalty (§3); smaller moves are noise. */
const STRONG_SECTOR_MOVE_PERCENT = 1;
const BEAR_TRENDS: RegimeState[] = ["BEAR", "STRONG_BEAR"];

/** The benchmark's daily trend state while evaluating a stock - null for an index, or when it can't be read. */
async function benchmarkTrendState(underlyingSymbol: string): Promise<RegimeState | null> {
  if (INDEX_UNDERLYINGS.has(underlyingSymbol.toUpperCase())) return null;
  try {
    return directionalState(await technicalContextService.getDailyTrend(BENCHMARK_INDEX));
  } catch {
    return null;
  }
}

/** Nifty's daily trend components for the swing rules - null for an index, or when it can't be read. */
async function niftyDailyTrend(isIndex: boolean): Promise<TrendComponents | null> {
  if (isIndex) return null;
  try {
    return await technicalContextService.getDailyTrend(BENCHMARK_INDEX);
  } catch {
    return null;
  }
}

const isBearish = (sentiment: MarketSentiment) => sentiment === "STRONG_BEARISH" || sentiment === "BEARISH" || sentiment === "MILD_BEARISH";

/**
 * Overlays on shares the user already holds (Parts 33-35) - never offered
 * without the shares. Hedges make sense even when the regime is unclear.
 */
export function holdingStrategies(condition: MarketCondition, sentiment: MarketSentiment): StrategyType[] {
  if (isBearish(sentiment)) return ["PROTECTIVE_PUT", "COLLAR"];
  if (condition === "UNCERTAIN" || condition === "EVENT_DRIVEN" || condition === "HIGH_VOLATILITY" || condition === "VOLATILITY_EXPANSION") {
    return ["COLLAR", "PROTECTIVE_PUT"];
  }
  // Mildly bullish or flat: harvest premium. Strongly bullish: don't cap the upside.
  if (sentiment === "NEUTRAL" || sentiment === "MILD_BULLISH") return ["COVERED_CALL"];
  return [];
}

/**
 * Expected move vs breakeven (Parts 16, 22, 24, 26, 31-32): a long-premium
 * trade's breakeven must be reachable; a short-premium trade's breakevens
 * must contain the expected range; a butterfly's target must sit inside it.
 * Returns why the candidate fails, or null when it passes. Structures that
 * need a move can't be validated without an expected move.
 */
export function expectedMoveRejection(strategy: StrategyType, payoff: PayoffDto, legs: StrategyLegDto[] = []): string | null {
  const em = payoff.expectedMove ?? null;
  const breakevens = [...payoff.breakevens].sort((a, b) => a - b);
  const low = breakevens[0];
  const high = breakevens[breakevens.length - 1];
  const fmt = (value: number) => Math.round(value * 100) / 100;
  const needsEm = "Expected move unavailable (no usable IV / expiry) - can't confirm the move reaches breakeven";
  const range = em ? `${fmt(em.lowerBound)}-${fmt(em.upperBound)}` : "";

  switch (strategy) {
    case "LONG_CALL":
    case "BULL_CALL_SPREAD":
      if (!em) return needsEm;
      return low > em.upperBound ? `Breakeven ${fmt(low)} is beyond the expected upside (${fmt(em.upperBound)})` : null;

    case "LONG_PUT":
    case "BEAR_PUT_SPREAD":
      if (!em) return needsEm;
      return high < em.lowerBound ? `Breakeven ${fmt(high)} is beyond the expected downside (${fmt(em.lowerBound)})` : null;

    case "LONG_STRADDLE":
    case "LONG_STRANGLE":
      if (!em) return needsEm;
      return low < em.lowerBound && high > em.upperBound
        ? `Expected move (${range}) doesn't reach either breakeven (${fmt(low)} / ${fmt(high)}) - premium too expensive for the move`
        : null;

    case "CALL_BACKSPREAD":
      if (!em) return needsEm;
      return high > em.upperBound ? `Upside breakeven ${fmt(high)} is beyond the expected move (${fmt(em.upperBound)}) - not enough room to profit` : null;
    case "PUT_BACKSPREAD":
      if (!em) return needsEm;
      return low < em.lowerBound ? `Downside breakeven ${fmt(low)} is beyond the expected move (${fmt(em.lowerBound)}) - not enough room to profit` : null;

    case "SHORT_STRADDLE":
    case "SHORT_STRANGLE":
    case "IRON_CONDOR":
      if (!em) return "Expected move unavailable - can't confirm the range is contained";
      return low > em.lowerBound || high < em.upperBound ? `Expected move (${range}) is not contained inside the breakevens (${fmt(low)} / ${fmt(high)})` : null;

    case "CALL_RATIO_SPREAD":
      if (!em) return "Expected move unavailable - can't confirm the upside risk zone is out of reach";
      return high < em.upperBound ? `Expected move reaches the unlimited-loss zone above ${fmt(high)}` : null;
    case "PUT_RATIO_SPREAD":
      if (!em) return "Expected move unavailable - can't confirm the downside risk zone is out of reach";
      return low > em.lowerBound ? `Expected move reaches the large-loss zone below ${fmt(low)}` : null;

    case "BUTTERFLY":
    case "PUT_BUTTERFLY": {
      if (!em) return "Expected move unavailable - can't place the butterfly's profit zone";
      const body = legs.find((leg) => leg.action === "SELL")?.strike;
      return body !== undefined && (body < em.lowerBound || body > em.upperBound) ? `Target ${body} is outside the expected range (${range})` : null;
    }

    default:
      return null;
  }
}

/**
 * Direction vs strategy (Parts 13, 62-63): a strategy whose P&L leans one
 * way must not survive when independent evidence points the other way, and
 * range strategies must not survive strong directional evidence. Returns
 * why it's rejected, or null.
 */
/**
 * `context`: the user's trader type and the underlying's market state. A type whose holds outlast the five-minute
 * read (TRADER_RULES.shortTermReadGates false) isn't vetoed by an uncertain or range-bound read when the daily trend
 * agrees with the trade - its own timeframes then decide (timeframeSignal holds it at Watch unless they say Buy).
 */
/** How sure the five-minute read must be before a short hold trades its direction against (or without) the daily trend. */
export const SHORT_TERM_MIN_CONFIDENCE = 60;

/**
 * Directional spreads for a short hold when the daily trend points one way and the five-minute read is confident
 * the other - a bullish day turning down this morning. The daily state offers only its own direction, and the
 * five-minute read then vetoes all of it, so a same-day trader was left with nothing on exactly the move they trade.
 * Only against a daily TREND: a trendless day stays non-directional (a short-term read there is mostly momentum
 * noise - an overbought RSI with ADX 10 is not a direction), and a range that really breaks out already becomes a
 * directional state. Defined-risk spreads only (a naked option's gates want a strong daily trend), never in a
 * blocked state or into an event, and marked shortTermOnly: a longer-hold type never sees them
 * (radarPersonalize); every gate still applies.
 */
export function shortTermCandidates(ms: MarketStateDto, prediction: PredictionDto | null, offered: StrategyType[]): StrategyType[] {
  if (ms.blocked || ms.state === "EVENT_MODE" || ms.overlays.includes("EVENT_MODE") || !prediction) return [];
  const { direction, directionConfidence } = prediction;
  if ((direction !== "UP" && direction !== "DOWN") || directionConfidence < SHORT_TERM_MIN_CONFIDENCE) return [];
  const dailyAgainst = direction === "UP" ? BEAR_STATES.includes(ms.state) : BULL_STATES.includes(ms.state);
  if (!dailyAgainst || offered.some((strategy) => strategyBias(strategy) === direction)) return [];
  return direction === "UP" ? ["BULL_CALL_SPREAD", "BULL_PUT_SPREAD"] : ["BEAR_PUT_SPREAD", "BEAR_CALL_SPREAD"];
}

/**
 * The five-minute read is recomputed from scratch every scan and flips between UP/DOWN and UNCERTAIN/NEUTRAL on
 * single ticks - a setup vetoed on one read and back on the next flickered on and off the radar (and was
 * invalidated and re-versioned each time). Like the direction tracker's CONFIRM_MS, an unclear read only removes a
 * setup already on screen once it has persisted this long.
 */
const UNCLEAR_READ_CONFIRM_MS = 60_000;
const unclearSince = new Map<string, number>();
const isUnclear = (prediction: PredictionDto | null) => prediction?.direction === "UNCERTAIN" || prediction?.direction === "NEUTRAL";

/** Records this symbol's read; true once it has been unclear for UNCLEAR_READ_CONFIRM_MS. */
export function unclearReadPersisted(symbol: string, prediction: PredictionDto | null, now: number): boolean {
  if (!isUnclear(prediction)) {
    unclearSince.delete(symbol);
    return false;
  }
  const since = unclearSince.get(symbol) ?? now;
  if (!unclearSince.has(symbol)) unclearSince.set(symbol, now);
  return now - since >= UNCLEAR_READ_CONFIRM_MS;
}

/** Test hook. */
export function resetUnclearReads(): void {
  unclearSince.clear();
}

export function predictionRejection(
  strategy: StrategyType,
  prediction: PredictionDto | null,
  context: { traderType?: TraderType | null; marketState?: MarketStateDto | null } = {}
): string | null {
  if (!prediction) return null;
  const lean = strategyBias(strategy);
  const { direction, directionConfidence } = prediction;
  // Credit/ratio structures profit if price merely doesn't move against them.
  const toleratesFlat = ["BULL_PUT_SPREAD", "BEAR_CALL_SPREAD", "CALL_RATIO_SPREAD", "PUT_RATIO_SPREAD", "DIAGONAL_SPREAD"].includes(strategy);

  if (lean === "UP" || lean === "DOWN") {
    if ((lean === "UP" && direction === "DOWN") || (lean === "DOWN" && direction === "UP")) {
      return `Evidence points ${direction} (${directionConfidence}% confidence) - against this strategy's ${lean.toLowerCase()} lean`;
    }
    const state = context.marketState?.state as RegimeState | undefined;
    const trendAgrees = state !== undefined && (lean === "UP" ? BULL_STATES : BEAR_STATES).includes(state);
    const longerHold = context.traderType ? !TRADER_RULES[context.traderType].shortTermReadGates : false;
    if (longerHold && trendAgrees) return null;
    if (direction === "UNCERTAIN") return "Independent evidence conflicts - no reliable direction for a directional trade";
    if (direction === "NEUTRAL" && !toleratesFlat) return "Evidence expects a contained range - no directional conviction for this trade";
    return null;
  }
  if (lean === "NEUTRAL" && (direction === "UP" || direction === "DOWN") && directionConfidence >= 60) {
    return `Strong ${direction.toLowerCase()} evidence (${directionConfidence}%) - the range assumption is unlikely to hold`;
  }
  if (lean === "NEUTRAL" && direction === "UNCERTAIN") return "Independent evidence conflicts - the range assumption isn't reliable";
  if (lean === "VOLATILITY" && direction === "NEUTRAL" && directionConfidence >= 60) {
    return `Evidence expects a contained range (${directionConfidence}%) - paying for a big move isn't justified`;
  }
  return null;
}

function explainStrategy(strategy: StrategyType, underlyingSymbol: string, regime: MarketRegimeDto, payoff: PayoffDto, prediction: PredictionDto | null, marketState?: MarketStateDto | null): string {
  const { condition, sentiment, indicators } = regime;
  const conditionText = marketState ? regimeLabel(marketState.state) : condition.replace(/_/g, " ").toLowerCase();
  const vixText = indicators.indiaVix !== null ? ` (India VIX ${indicators.indiaVix.toFixed(1)})` : "";
  const emText = payoff.expectedMove ? ` Expected range by expiry: ${payoff.expectedMove.lowerBound}-${payoff.expectedMove.upperBound}.` : "";
  const predictionText = prediction ? ` ${prediction.summary}` : "";

  const volText = marketState?.volatility.pricing ? ` Options look ${marketState.volatility.pricing.toLowerCase()} vs realized volatility.` : "";
  return `${underlyingSymbol} is ${conditionText}${marketState ? "" : ` and ${sentiment.toLowerCase()}`}${vixText} - a ${STRATEGY_LABELS[strategy]} fits this setup.${volText}${emText}${predictionText}`;
}

/** Numeric spot levels whose break invalidates this exact version - enforced by the radar every scan (Part 39/59). */
function invalidationLevelsFor(strategy: StrategyType, legs: StrategyLegDto[], payoff: PayoffDto, supportResistance: SupportResistanceDto, prediction: PredictionDto | null) {
  const sells = legs.filter((leg) => leg.action === "SELL" && leg.optionType !== "EQ").map((leg) => leg.strike);
  const [low, high] = [Math.min(...payoff.breakevens), Math.max(...payoff.breakevens)];
  switch (strategy) {
    case "BULL_PUT_SPREAD":
      return { below: sells.length ? Math.min(...sells) : null, above: null };
    case "BEAR_CALL_SPREAD":
      return { below: null, above: sells.length ? Math.max(...sells) : null };
    case "IRON_CONDOR":
    case "IRON_BUTTERFLY":
    case "SHORT_STRADDLE":
    case "SHORT_STRANGLE":
    case "BUTTERFLY":
    case "PUT_BUTTERFLY":
      return payoff.breakevens.length >= 2 ? { below: low, above: high } : { below: null, above: null };
    case "CALL_RATIO_SPREAD":
      return { below: null, above: Number.isFinite(high) ? high : null };
    case "PUT_RATIO_SPREAD":
      return { below: Number.isFinite(low) ? low : null, above: null };
    case "LONG_CALL":
    case "BULL_CALL_SPREAD":
      return { below: supportResistance.nearestSupport ?? prediction?.invalidationLevels.below ?? null, above: null };
    case "LONG_PUT":
    case "BEAR_PUT_SPREAD":
      return { below: null, above: supportResistance.nearestResistance ?? prediction?.invalidationLevels.above ?? null };
    default:
      return { below: null, above: null };
  }
}

/** Human-readable conditions under which this opportunity stops being valid - each is re-checked by the next scan's full recompute. */
function buildInvalidationConditions(
  strategy: StrategyType,
  legs: StrategyLegDto[],
  regime: MarketRegimeDto,
  levels: { below: number | null; above: number | null },
  prediction: PredictionDto | null
): string[] {
  const conditions = [
    `Market regime changes from ${regime.condition.replace(/_/g, " ").toLowerCase()} / ${regime.sentiment.replace(/_/g, " ").toLowerCase()}`,
    "Market data goes stale or data quality drops below the tradable floor",
    "Any leg loses its two-sided quote or its spread widens past the liquidity limit",
    "Strikes re-selected on a later scan (this version is superseded)",
    `Expiry ${legs.find((leg) => leg.optionType !== "EQ")?.expiry ?? "?"} passes`,
  ];
  if (levels.below !== null) conditions.push(`Spot breaks below ${levels.below}`);
  if (levels.above !== null) conditions.push(`Spot breaks above ${levels.above}`);
  if (prediction) conditions.push(`The ${prediction.direction.toLowerCase()} prediction flips or loses its evidence (valid until ${prediction.validUntil})`);
  if (["LONG_CALL", "LONG_PUT", "LONG_STRADDLE", "LONG_STRANGLE", "BULL_CALL_SPREAD", "BEAR_PUT_SPREAD", "CALL_BACKSPREAD", "PUT_BACKSPREAD"].includes(strategy)) {
    conditions.push("Expected move shrinks so it no longer reaches breakeven (IV crush / time decay)");
  }
  return conditions;
}

// Market events overlapping [now, expiry], cached briefly - many tracked
// symbols share an expiry, so this avoids re-querying the same small table.
const eventsByExpiryCache = new Map<string, { events: Awaited<ReturnType<typeof marketEventRepository.findOverlapping>>; cachedAt: number }>();
const EVENTS_CACHE_TTL_MS = 10_000;

async function findOverlappingEventsCached(expiryDate: Date) {
  const key = expiryDate.toISOString();
  const cached = eventsByExpiryCache.get(key);
  const now = Date.now();
  if (cached && now - cached.cachedAt < EVENTS_CACHE_TTL_MS) return cached.events;

  const events = await marketEventRepository.findOverlapping(new Date(), expiryDate);
  eventsByExpiryCache.set(key, { events, cachedAt: now });
  return events;
}

/** Test hook - drops the short-lived events cache. */
export function clearEventsCache(): void {
  eventsByExpiryCache.clear();
}

// The ATM strike last used per underlying & expiry: held until spot moves ATM_HOLD_BAND of a step past it, so
// legs aren't rebuilt around a new ATM on boundary jitter. Refreshed on every evaluation - while the radar scans,
// the TTL never lapses and this is pure band hysteresis; it only expires once evaluations stop.
const atmStrikeCache = new Map<string, { strike: number; cachedAt: number }>();
const ATM_CACHE_TTL_MS = 60_000;
/** Furthest expiry fetched for a trader type that needs more time than the nearest ones - no LEAPS-style contracts. */
const MAX_TRADER_EXPIRY_DAYS = 100;

export function clearAtmStrikeCache(): void {
  atmStrikeCache.clear();
}

export { eventAffects };

const SESSION_BLOCK_REASON = {
  CLOSED: "Market is closed - no live opportunities are generated outside trading hours.",
  OPENING: "Opening minutes - the opening range isn't confirmed yet, so no new opportunities until it settles.",
  CLOSING: "Too close to the market close - no new opportunities in the final minutes (thin liquidity, overnight risk).",
} as const;

const SESSION_CLOSE_UTC_MINUTES = 10 * 60; // 15:30 IST

function minutesToClose(now: Date): number {
  return SESSION_CLOSE_UTC_MINUTES - (now.getUTCHours() * 60 + now.getUTCMinutes());
}

/** Everything the prediction engine needs, from what this evaluation already fetched. */
function buildPrediction(regime: MarketRegimeDto, technicalContext: TechnicalContextDto, daysToExpiry: number, now: Date): PredictionDto {
  const i = regime.indicators;
  return predict({
    spot: i.ltp,
    mediumTermChangePercent: technicalContext.mediumTermChangePercent,
    shortTermChangePercent: technicalContext.shortTermChangePercent,
    intradayChangePercent: i.priceChangePercent,
    gapPercent: i.gapPercent ?? null,
    dayHigh: i.dayHigh,
    dayLow: i.dayLow,
    nearestSupport: technicalContext.nearestSupport,
    nearestResistance: technicalContext.nearestResistance,
    vwapDeviationPercent: i.vwapDeviationPercent ?? null,
    oiFlowRatio: i.oiFlowRatio ?? null,
    oiRead: regime.oiAnalysis?.directionalRead ? { score: regime.oiAnalysis.directionalRead.score, detail: regime.oiAnalysis.directionalRead.detail } : null,
    oiWeight: getFeatureWeight("OI_STATE"),
    indicatorRead: technicalContext.indicatorRead ?? null,
    indicatorWeight: getFeatureWeight("TA_INDICATORS"),
    bookImbalance: i.bookImbalance ?? null,
    marketChangePercent: i.marketChangePercent ?? null,
    relativeVolume: i.relativeVolume ?? null,
    relativeRange: i.relativeRange ?? null,
    impliedVol: i.averageIv,
    realizedVol: technicalContext.realizedVolatility ?? null,
    atrPercent: technicalContext.atrPercent ?? null,
    daysToExpiry: daysToExpiry > 0 ? daysToExpiry : null,
    minutesToClose: minutesToClose(now) > 0 ? minutesToClose(now) : null,
    dataQuality: regime.dataQuality?.score ?? 0,
    now,
  });
}

/** A user object marked for auto-pilot's own evaluation (radar scan / lock) - AUTO_PILOT_TIER_EXCEPTIONS apply. */
export type AutoPilotUser = User & { autoPilotScan?: boolean };
export function asAutoPilotUser(user: User): AutoPilotUser {
  return { ...user, autoPilotScan: true };
}
function isAutoPilotEvaluation(user: User | null | undefined): boolean {
  return (user as AutoPilotUser | null | undefined)?.autoPilotScan === true;
}

/** Index underlyings by name - independent of how the instrument key happens to be formatted. */
const INDEX_SYMBOLS = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "NIFTYNXT50", "SENSEX", "BANKEX"]);

const OPPORTUNITY_TTL_MS = 15 * 60_000;
const IST_OPEN_UTC_MINUTES = 3 * 60 + 45; // 09:15 IST

/** Rejections from the older string-returning checks, mapped to a standard code. */
function codeForExpectedMove(reason: string): ReasonCode {
  return reason.startsWith("Expected move unavailable") ? "MISSING_DATA" : "BREAKEVEN_TOO_FAR";
}

/** §65 - the rulebook state of one opportunity. */
function recommendationStateFor(status: "EMERGING" | "WATCH" | "READY", heldBack: string[], paused: boolean): RecommendationState {
  if (paused) return "RECALCULATE";
  if (heldBack.some((reason) => reason.startsWith("Direction change not yet confirmed"))) return "WAIT_CONFIRMATION";
  return status === "READY" && heldBack.length === 0 ? "QUALIFIED" : "WATCH";
}

interface ChainContext {
  expiry: string;
  expiryClose: Date;
  rows: OptionChainRowDto[];
  daysToExpiry: number;
  eventRisk: { name: string; riskLevel: "LOW" | "MEDIUM" | "HIGH" } | null;
  highEvent: MarketEventRow | null;
  eventMove: EventMoveDto | null;
}
type MarketEventRow = Awaited<ReturnType<typeof marketEventRepository.findOverlapping>>[number];

/**
 * The radar registers what it shows (structure on screen, confirmed state) so every evaluation for a user - the
 * setup page, its live updates, a lock - picks the same strikes and states the same status as the radar row.
 * Callers that pass `incumbents` themselves (the radar's own scan) are left alone.
 */
let radarView: ((symbol: string, userId?: string) => Incumbents) | null = null;
export function setRadarViewProvider(provider: ((symbol: string, userId?: string) => Incumbents) | null): void {
  radarView = provider;
}

export async function findOpportunity(
  underlyingSymbol: string,
  userId?: string,
  // Callers that already have the user resolved pass it here (including
  // `null` for "resolved, no such user") to skip re-fetching it.
  preloadedUser?: User | null,
  // `incumbents`: the structures already on screen - kept over near-tied re-selections (strike hysteresis).
  options: { now?: Date; incumbents?: Incumbents } = {}
): Promise<OpportunityResponseDto> {
  try {
    const now = options.now ?? new Date();
    const fromRadarView = options.incumbents === undefined && radarView !== null;
    const incumbents: Incumbents = options.incumbents ?? radarView?.(underlyingSymbol, userId) ?? {};
    const config = await strategyConfigService.getActiveConfig();
    const safeMode = getSafeModePolicy(now.getTime());
    const { regime, chain: regimeChain } = await marketRegimeService.getMarketRegimeWithChain(underlyingSymbol, config.vixHighThreshold, config.vixLowThreshold);

    const { condition, sentiment, indicators } = regime;
    const rejectedStrategies: RejectedStrategyDto[] = [];
    const reject = (strategy: StrategyType, reason: string, code: ReasonCode, category: RejectionCategory = categoryForCode(code)) =>
      rejectedStrategies.push({ strategy, reason, category, code });
    let prediction: PredictionDto | null = null;
    let signals: SignalAssessmentDto | null = null;
    let technicalContext: TechnicalContextDto | null = null;
    let marketState: MarketStateDto | null = null;
    const { ready: readyCutoff, watch: watchCutoff } = statusCutoffs(config, safeMode.readyScoreBoost);
    const assess = async (activeEvent: { name: string; riskLevel: string } | null) => {
      if (!prediction) return null;
      return assessSignals({
        prediction,
        regime,
        technicalContext,
        sector: await getSectorRead(underlyingSymbol, now.getTime()),
        trajectory: liveDirectionTracker.update(underlyingSymbol, prediction, now.getTime()),
        activeEvent,
        oiWeight: getFeatureWeight("OI_STATE"),
      });
    };
    const result = (opportunities: ScoredOpportunityDto[], noOpportunityReason: string | null, noTradeCode: ReasonCode | null = null): OpportunityResponseDto => {
      const codes = noOpportunityReason ? [...new Set([noTradeCode, ...rejectedStrategies.map((item) => item.code)].filter((code): code is ReasonCode => Boolean(code)))] : [];
      const finalState: RecommendationState = opportunities[0]?.recommendationState
        ?? (signals?.paused.active ? "RECALCULATE" : noTradeCode === "GAP_UNRESOLVED" || noTradeCode === "FAILED_BREAKOUT" ? "WAIT_CONFIRMATION" : "NO_TRADE");
      return {
        underlyingSymbol,
        regime,
        opportunities,
        noOpportunityReason,
        rejectedStrategies,
        evaluatedAt: now.toISOString(),
        prediction,
        advice: buildAdvice(underlyingSymbol, prediction, opportunities, rejectedStrategies, noOpportunityReason),
        safeMode: safeMode.level,
        signals,
        decision: radarDecision({
          opportunities,
          rejected: rejectedStrategies,
          dataUsable: Boolean(regime.dataQuality && regime.dataQuality.status !== "STALE" && regime.dataQuality.score >= env.market.minDataQuality),
          assessment: signals,
          regimeCondition: condition,
          readyCutoff,
          readyBlockedBy: safeMode.allowReady ? null : `Safe mode (${safeMode.reasons[0] ?? "data health"}) - setups can be watched, none turns Ready until it clears`,
        }),
        marketState,
        finalState,
        noTradeCodes: codes,
        breadth: marketService.getMarketBreadth(now.getTime()),
        radarStatus: radarStatusFor({ topState: opportunities[0]?.recommendationState, finalState, codes, rejectedCodes: rejectedStrategies.map((item) => item.code).filter((code): code is ReasonCode => Boolean(code)) }),
      };
    };

    // Gate 1 - data. Stale or unknown data never produces a live
    // opportunity (or a prediction); the regime read stays informational.
    const dataQuality = regime.dataQuality;
    if (!dataQuality || dataQuality.status === "STALE") {
      return result([], `Market data is not live - ${dataQuality?.issues.join("; ") || "data quality unknown"}. Showing the market read for information only.`, "DATA_STALE");
    }
    // Every level, strike and expected move is measured from spot - a broken print can't be read at all.
    if (!(Number.isFinite(indicators.ltp) && indicators.ltp > 0)) {
      return result([], `Underlying price is invalid (${indicators.ltp}) - no trade on a broken tick.`, "DATA_STALE");
    }

    const expiry = indicators.nearestExpiry;
    const expiryClose = expiry ? new Date(`${expiry.slice(0, 10)}T10:00:00.000Z`) : null;
    const daysToExpiry = expiryClose ? (expiryClose.getTime() - now.getTime()) / 86_400_000 : 0;
    technicalContext = await technicalContextService.getTechnicalContext(underlyingSymbol, indicators.ltp);
    // The levels this evaluation relies on - a live cross triggers an immediate revalidation.
    setKnownLevels(underlyingSymbol, technicalContext.nearestSupport, technicalContext.nearestResistance);
    // The prediction is information in its own right - computed before the
    // remaining gates so a NO_TRADE answer still says what's expected.
    prediction = buildPrediction(regime, technicalContext, daysToExpiry, now);
    // Locked-trade alerts act on the cached read - one made from unusable data must not reverse,
    // weaken or tighten anything. The monitor sees "no fresh prediction" instead.
    if (prediction && dataQuality.score >= env.market.minDataQuality) rememberPrediction(underlyingSymbol, prediction, now.getTime());
    // Even outside a pause window, recent news is the only acceptable explanation for a fast move.
    const recentNews = getRecentNews(underlyingSymbol)[0];
    signals = await assess(null);
    if (signals?.moveReason === "UNKNOWN" && recentNews && now.getTime() - new Date(recentNews.seenAt).getTime() <= 60 * 60_000) {
      signals.moveReason = `News: ${recentNews.title}`;
    }
    if (signals) signals.news = getRecentNews(underlyingSymbol).slice(0, 5);

    if (dataQuality.score < env.market.minDataQuality) {
      return result([], `Data quality too low to trade (${Math.round(dataQuality.score * 100)}%): ${dataQuality.issues.join("; ")}.`, "DATA_STALE");
    }

    // Gate 2 - session phase (opening noise, closing liquidity, holidays).
    const phase = getSessionPhase(now);
    if (phase !== "REGULAR") {
      return result([], SESSION_BLOCK_REASON[phase], "SESSION_CLOSED");
    }
    if (!expiry || !expiryClose) {
      return result([], "No option expiry data available for this underlying.", "CONTRACT_UNAVAILABLE");
    }
    // A stale expiry list can still name a contract that has already settled - never build on it.
    if (daysToExpiry < 0) {
      return result([], `The nearest listed expiry (${expiry.slice(0, 10)}) has already passed - no live contract to trade.`, "CONTRACT_UNAVAILABLE");
    }

    const chain = regimeChain ?? (await optionChainService.getOptionChain({ underlyingSymbol, expiry }));

    // Gate 3 - cross-source consistency (§3): spot feed vs the spot implied by ATM put-call parity.
    // Stocks get a dividend allowance below spot; indices don't (their dividend drag over one expiry is negligible).
    const parityIsIndex = INDEX_SYMBOLS.has(underlyingSymbol.toUpperCase()) || Boolean(keyForUnderlyingSymbol(underlyingSymbol)?.includes("_INDEX|"));
    const parity = parityCheck(chain.rows, indicators.ltp, daysToExpiry, undefined, undefined, parityIsIndex ? 0 : env.strategy.parityDividendAllowancePercent);
    if (!parity.ok) {
      return result([], `Data sources disagree: spot ${indicators.ltp} vs ${parity.impliedSpot} implied by the option chain (${parity.deviationPercent}% apart) - no trade until they reconcile.`, "DATA_CONFLICT");
    }

    // Gate 3b - the nearest future must agree with spot + carry (§3).
    const futures = await checkFuturesAgainstSpot(underlyingSymbol, indicators.ltp, now.getTime());
    if (futures && !futures.ok) {
      return result([], `Data sources disagree: ${futures.detail} - no trade until they reconcile.`, "DATA_CONFLICT");
    }

    // Events for the nearest expiry, plus an event/news in progress.
    const severity = { LOW: 0, MEDIUM: 1, HIGH: 2 } as const;
    const eventsUntil = async (close: Date) => (await findOverlappingEventsCached(close)).filter((item) => eventAffects(item, underlyingSymbol));
    const nearestEvents = await eventsUntil(expiryClose);
    const topEvent = [...nearestEvents].sort((a, b) => severity[b.riskLevel] - severity[a.riskLevel])[0];
    // A HIGH-impact event before expiry that is already inside the window the monitor uses to flag "review exit"
    // (from 15:00 IST the session before it): a new non-event setup locked now would be told to review its exit the
    // instant it is created. The same predicate as lockedTradeRules' EVENT_AHEAD, so entry and monitor stay in step.
    const imminentHighEvent = nearestEvents.find(
      (item) =>
        item.riskLevel === "HIGH" &&
        item.startDate instanceof Date &&
        item.startDate.getTime() > now.getTime() &&
        now.getTime() >= Date.parse(istTimeOn(item.startDate.getTime() - 86_400_000, 15, 0))
    ) ?? null;
    // A HIGH-impact event that has just started (within 15 min): pause and
    // revalidate rather than act on a pre-event read (Part 26).
    const activeEvent = nearestEvents.find(
      (item) => item.riskLevel === "HIGH" && item.startDate instanceof Date && item.startDate.getTime() <= now.getTime() && now.getTime() - item.startDate.getTime() <= 15 * 60_000
    );
    // A just-published announcement about this symbol pauses it the same way (PAUSE -> REVALIDATE -> UPDATE).
    const activeNews = getActiveNews(underlyingSymbol, now.getTime());
    const worldShock = activeWorldShock(now.getTime());
    if (worldShock) signals = await assess({ name: shockText(worldShock), riskLevel: "NEWS" });
    else if (activeEvent) signals = await assess({ name: activeEvent.name, riskLevel: activeEvent.riskLevel });
    else if (activeNews) signals = await assess({ name: `News: ${activeNews.title}`, riskLevel: "NEWS" });

    // Market state (§§4-24): regime, direction, volatility, structure - from many components.
    const support = technicalContext.nearestSupport;
    const resistance = technicalContext.nearestResistance;
    const underlyingKey = keyForUnderlyingSymbol(underlyingSymbol);
    const isIndexUnderlying = Boolean(underlyingKey?.startsWith("NSE_INDEX|") || underlyingKey?.startsWith("BSE_INDEX|"));
    const breadth = marketService.getMarketBreadth(now.getTime());
    const structure = detectStructure({ spot: indicators.ltp, support, resistance, bars: underlyingKey ? liveBarStore.getBars(underlyingKey) : [], intraday: indicators.intraday ?? null });
    // IV rank source: India VIX for indices, the stock's own daily ATM IV once 60+ days exist, realized-vol history until then.
    const vixHistory = technicalContext.vixHistory ?? null;
    const ivHistory = technicalContext.ivHistory && technicalContext.ivHistory.length >= 60 ? technicalContext.ivHistory : null;
    const rank = vixHistory
      ? { history: vixHistory, current: indicators.indiaVix !== null ? indicators.indiaVix / 100 : null, source: "VIX" as const }
      : ivHistory
        ? { history: ivHistory, current: indicators.averageIv, source: "IV" as const }
        : { history: technicalContext.rvSeries ?? null, current: technicalContext.realizedVolatility ?? null, source: "REALIZED_VOL" as const };
    const volatility = computeVolatilityState({
      iv: indicators.averageIv,
      rv: technicalContext.realizedVolatility ?? null,
      rankHistory: rank.history,
      rankCurrent: rank.current,
      rankSource: rank.source,
      daysToExpiry,
      vixDetails: regime.vixDetails,
      rvSeries: technicalContext.rvSeries,
      structureWarning: structure.state.startsWith("BREAKOUT_WARNING"),
      eventBeforeExpiry: topEvent?.riskLevel === "HIGH",
    });
    const istMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
    marketState = classifyMarketState({
      dataQualityScore: dataQuality.score,
      minDataQuality: env.market.minDataQuality,
      trend: technicalContext.trend ?? null,
      volatility,
      structure,
      condition,
      vixDetails: regime.vixDetails,
      dayChangePercent: indicators.priceChangePercent,
      gapPercent: indicators.gapPercent ?? null,
      minutesSinceOpen: istMinutes - IST_OPEN_UTC_MINUTES,
      daysToExpiry,
      eventInProgress: activeEvent ? activeEvent.name : activeNews ? `News: ${activeNews.title}` : null,
      highEventBeforeExpiry: topEvent?.riskLevel === "HIGH" ? topEvent.name : null,
    });
    rememberMarketState(underlyingSymbol, marketState, now.getTime());
    // Today's index move is already evidence; the index's daily trend is the regime a stock trades inside (§§2, 24).
    const benchmarkTrend = await benchmarkTrendState(underlyingSymbol);

    const user = preloadedUser !== undefined ? preloadedUser : userId ? await userRepository.findById(userId) : null;
    if (userId && !user) throw new NotFoundError("User not found");
    const riskContext = userId ? await portfolioRiskService.getRiskContext(userId) : null;
    const hasTodayFn = Object.prototype.hasOwnProperty.call(trackedTradeRepository, "findTodayEnteredByUser");
    const openTrades = userId && isSchemaCurrent()
      ? (hasTodayFn
          ? await trackedTradeRepository.findTodayEnteredByUser(userId, now.getTime()).catch(() => [])
          : await trackedTradeRepository.findOpenByUser(userId).catch(() => []))
      : [];

    const openViewPositions = openTrades
      .filter((trade) => OPEN_STATUSES.includes(trade.status))
      .map((trade) => viewPositionFromTrade(trade as never, (legs, spot, units) => evaluatePnLAtPrice(trade.strategy as StrategyType, legs, spot, units), { intraday: user?.traderType === "INTRADAY_TRADER" || user?.traderType === "SCALPER" }));
    const heldShares = riskContext?.holdings.get(underlyingSymbol.toUpperCase()) ?? riskContext?.holdings.get(underlyingSymbol) ?? 0;
    const lotSize = chain.rows.find((row) => row.call?.lotSize)?.call?.lotSize ?? 1;
    const candidateSet = candidatesForState(marketState);
    // Short holds read direction on the short-term evidence, not the daily trend alone.
    const shortTerm = !user?.traderType || TRADER_RULES[user.traderType].shortTermReadGates ? shortTermCandidates(marketState, prediction, candidateSet.candidates) : [];
    const shortTermOnly = new Set<StrategyType>(shortTerm);
    candidateSet.candidates.push(...shortTerm);
    const holding = heldShares >= lotSize && heldShares > 0 ? holdingStrategies(condition, sentiment) : [];
    const rawStrategies = [...new Set([...candidateSet.candidates, ...holding])];
    // Also try what the walk-forward backtest proved for this market at the viewer's holding period - after the
    // state's own families, through every gate below (config, trader type, expiry, edge after costs, levels,
    // prediction veto). The best-scoring structure that passes wins. Not while the state is blocked (stale data,
    // halt) or in event mode, where direction isn't assumed.
    if (!marketState.blocked && marketState.state !== "EVENT_MODE") {
      for (const strategy of await provenStrategiesFor(underlyingSymbol, user?.traderType).catch(() => [])) {
        if (strategy in STRATEGY_CATALOG && !rawStrategies.includes(strategy as StrategyType)) rawStrategies.push(strategy as StrategyType);
      }
    }
    // VALIDATION_GATE=TODAY: a plain CE (up) and PE (down) buy is always tried as well; every live check below still
    // applies, so the one against the market's direction drops out there.
    if (validationGateMode() === "TODAY" && !marketState.blocked && marketState.state !== "EVENT_MODE") {
      for (const strategy of ["LONG_CALL", "LONG_PUT"] as StrategyType[]) if (!rawStrategies.includes(strategy)) rawStrategies.push(strategy);
    }
    // OPTIONS_PLAYBOOK=ON: what fits this trade type and trend is tried too, through every gate below.
    const playbook = await playbookFor(underlyingSymbol, user?.traderType, now.getTime());
    if (!marketState.blocked && marketState.state !== "EVENT_MODE") {
      for (const rule of playbook) if (!rawStrategies.includes(rule.strategy)) rawStrategies.push(rule.strategy);
    }
    if (rawStrategies.length === 0) {
      const none = candidateSet.none ?? { code: "NO_STRATEGY_PASSES" as const, reason: "No strategy family fits this market state" };
      return result([], `${underlyingSymbol} is ${regimeLabel(marketState.state)} - ${none.reason}.`, none.code);
    }

    const enabledSet = new Set(config.enabledStrategies);
    for (const strategy of rawStrategies.filter((s) => !enabledSet.has(s))) {
      reject(strategy, "Disabled in admin strategy configuration", "STRATEGY_DISABLED");
    }
    // Options v2 (OPTIONS_STRATEGY_POLICY=ENFORCE, OFF by default): real-price losers are research only, not offered.
    const strategyPolicy = parseStrategyPolicy(env.optionsV2?.strategyPolicy);
    for (const strategy of rawStrategies.filter((s) => enabledSet.has(s) && policyBlock(s, strategyPolicy))) {
      reject(strategy, policyBlock(strategy, strategyPolicy)!, "STRATEGY_DISABLED");
      enabledSet.delete(strategy);
    }
    const strategies = rawStrategies.filter((s) => enabledSet.has(s));
    if (strategies.length === 0) {
      return result([], `${underlyingSymbol} is ${regimeLabel(marketState.state)} - every fitting strategy is disabled in configuration.`, "STRATEGY_DISABLED");
    }

    // Preferred strategies narrow the candidates only when enabled (env.risk.applyPreferredStrategies); default = every strategy.
    const preferred = new Set(env.risk.applyPreferredStrategies ? user?.preferredStrategies ?? [] : []);
    const eligibleStrategies = strategies.filter((candidate) => preferred.size === 0 || preferred.has(candidate) || STRATEGY_CATALOG[candidate].requiresHolding);
    for (const strategy of strategies.filter((candidate) => !eligibleStrategies.includes(candidate))) {
      reject(strategy, "Not in your preferred strategies", "USER_PREFERENCE");
    }
    if (eligibleStrategies.length === 0) {
      return result([], "No opportunity matched your preferred strategies.", "USER_PREFERENCE");
    }

    // Trader type: strategies whose shape doesn't fit how this user trades
    // (e.g. unlimited risk for a conservative investor, a calendar for an
    // intraday trader) - expiry vs holding period is checked per chain below.
    const traderType = user?.traderType ?? null;
    for (const strategy of [...eligibleStrategies]) {
      const reason = traderStrategyBlockReason(traderType, strategy, { autoPilot: isAutoPilotEvaluation(user) });
      if (reason) {
        reject(strategy, reason, "USER_PREFERENCE");
        eligibleStrategies.splice(eligibleStrategies.indexOf(strategy), 1);
      }
    }
    if (eligibleStrategies.length === 0) {
      return result([], `No strategy that fits this market suits a ${TRADER_RULES[traderType!].label}.`, "USER_PREFERENCE");
    }

    // Expiry universe (§37): the nearest expiry and the next one, each with its own events and expected move.
    const chainContext = async (exp: string, rows: OptionChainRowDto[]): Promise<ChainContext> => {
      const close = new Date(`${exp.slice(0, 10)}T10:00:00.000Z`);
      const events = await eventsUntil(close);
      const top = [...events].sort((a, b) => severity[b.riskLevel] - severity[a.riskLevel])[0];
      const highEvent = events.find((item) => item.riskLevel === "HIGH") ?? null;
      return {
        expiry: exp,
        expiryClose: close,
        rows,
        daysToExpiry: (close.getTime() - now.getTime()) / 86_400_000,
        eventRisk: top ? { name: top.name, riskLevel: top.riskLevel } : null,
        highEvent,
        eventMove: highEvent
          ? await getEventMove(underlyingSymbol, highEvent, rows, indicators.ltp, { realizedVol: technicalContext?.realizedVolatility ?? null, daysToExpiry: (close.getTime() - now.getTime()) / 86_400_000 })
          : null,
      };
    };
    const chains: ChainContext[] = [await chainContext(expiry, chain.rows)];
    let backMonth: BackMonthChain | undefined;
    const wantsBack = eligibleStrategies.some((strategy) => STRATEGY_CATALOG[strategy].needsBackMonth);
    if (env.strategy.compareNextExpiry || wantsBack) {
      try {
        const expiries = await optionChainService.getExpiries(underlyingSymbol);
        const nextExpiry = expiries.find((candidate) => new Date(candidate).getTime() > expiryClose.getTime());
        const usable = nextExpiry && (wantsBack || new Date(nextExpiry).getTime() - now.getTime() <= env.strategy.nextExpiryMaxDays * 86_400_000);
        if (nextExpiry && usable) {
          const nextChain = await optionChainService.getOptionChain({ underlyingSymbol, expiry: nextExpiry });
          backMonth = { expiry: nextExpiry, rows: nextChain.rows };
          // §37: the next expiry competes when it's a realistic alternative (weekly indices, stocks near the monthly roll) -
          // a month-plus-away contract isn't, and subscribing every such chain would double the feed load.
          const nextWithinWindow = new Date(nextExpiry).getTime() - now.getTime() <= env.strategy.nextExpiryMaxDays * 86_400_000;
          if (env.strategy.compareNextExpiry && nextWithinWindow && nextChain.rows.length) chains.push(await chainContext(nextExpiry, nextChain.rows));
        }
      } catch (err) {
        logger.warn({ err, underlyingSymbol }, "Failed to fetch the next expiry - evaluating the nearest expiry only this scan");
      }
    }
    // A trader type that needs more time than any expiry above (stocks list only monthlies: a Long-Term Investor's
    // 21 days falls inside the current monthly for most of the cycle, the next month's near expiry) gets the first
    // expiry that's long enough, instead of nothing. Its liquidity gates still decide whether that contract is tradable.
    const minDays = traderType ? TRADER_RULES[traderType].minDaysToExpiry : null;
    if (minDays !== null && !chains.some((c) => c.daysToExpiry >= minDays)) {
      try {
        const daysTo = (candidate: string) => (Date.parse(`${candidate.slice(0, 10)}T10:00:00.000Z`) - now.getTime()) / 86_400_000;
        const fitting = (await optionChainService.getExpiries(underlyingSymbol)).find((candidate) => daysTo(candidate) >= minDays && daysTo(candidate) <= MAX_TRADER_EXPIRY_DAYS);
        if (fitting) {
          const rows = fitting === backMonth?.expiry ? backMonth.rows : (await optionChainService.getOptionChain({ underlyingSymbol, expiry: fitting })).rows;
          if (rows.length) chains.push(await chainContext(fitting, rows));
        }
      } catch (err) {
        logger.warn({ err, underlyingSymbol, traderType }, "Failed to fetch an expiry long enough for the trader type");
      }
    }

    const baseOffsets = {
      wingOffset: config.wingOffset,
      strangleOffset: config.strangleOffset,
      innerWing: config.innerWing,
      outerWing: config.outerWing,
      butterflyWing: config.butterflyWing,
    };
    const liquidityFilters: LiquidityFilters = { minVolume: config.minVolume, maxBidAskSpreadPercent: config.maxBidAskSpreadPercent };
    const supportResistance: SupportResistanceDto = { nearestSupport: support, nearestResistance: resistance, distancePercent: technicalContext.distanceToNearestLevelPercent };
    const underlyingRef = { symbol: underlyingSymbol, instrumentKey: `${underlyingSymbol}:EQ`, spot: indicators.ltp };
    const forecastVol = indicators.averageIv && technicalContext.realizedVolatility ? (indicators.averageIv + technicalContext.realizedVolatility) / 2 : null;
    const lossLimit = perTradeLossLimit(user?.riskLevel);
    const toClose = minutesToClose(now);

    const opportunities: ScoredOpportunityDto[] = [];
    const unclearReadHeld = unclearReadPersisted(underlyingSymbol, prediction, now.getTime());

    for (const strategy of eligibleStrategies) {
      const profile = STRATEGY_CATALOG[strategy];

      // Radar spec §5: unlimited/poorly bounded loss is never auto-recommended,
      // whatever the user's risk level or broker margin.
      const restriction = restrictionFor(strategy);
      if (restriction) {
        reject(strategy, restriction.reason, "RESTRICTED_STRATEGY");
        continue;
      }
      if (poorlyBounded(profile) && !safeMode.allowUnlimitedRisk) {
        reject(strategy, `Safe mode ${safeMode.level}: unlimited-risk structures are disabled (${safeMode.reasons.join("; ")})`, "MODEL_UNCERTAINTY");
        continue;
      }
      // Ratio spreads / naked shorts only with a confirmed risk check (Part 31).
      if (profile.requiresRiskApproval && !riskContext) {
        reject(strategy, "Needs a confirmed margin and exposure check - only offered to a signed-in user with a connected broker", "PORTFOLIO_RISK");
        continue;
      }
      const directionConflict = predictionRejection(strategy, prediction, { traderType, marketState });
      // A setup already on screen isn't dropped on one unclear read - it's held back (never Ready) until the read has
      // stayed unclear for UNCLEAR_READ_CONFIRM_MS. A read pointing the other way still drops it at once.
      const pendingVeto = directionConflict && incumbents[strategy] && !unclearReadHeld && isUnclear(prediction) ? directionConflict : null;
      if (directionConflict && !pendingVeto) {
        reject(strategy, directionConflict, "NO_DIRECTIONAL_EDGE");
        continue;
      }

      // Case retrieval: how the most similar settled setups of this strategy
      // turned out. Once there are enough decisive cases it replaces the
      // coarse strategy+regime win rate as the historical-performance input.
      const similarCases = await similarCasesService.findSimilarCases({
        strategy,
        regimeCondition: condition,
        regimeSentiment: sentiment,
        predictedDirection: prediction?.direction ?? null,
        indiaVix: indicators.indiaVix,
        daysToExpiry: daysToExpiry > 0 ? daysToExpiry : null,
        score: null,
      });
      const historicalPerformance =
        similarCases.decisiveSample >= 8 && similarCases.winRate !== null
          ? { sampleSize: similarCases.decisiveSample, winRatePercent: similarCases.winRate * 100 }
          : await performanceAnalyticsService.getHistoricalWinRate(strategy, condition);

      type Candidate = { legs: StrategyLegDto[]; payoff: PayoffDto; scored: ReturnType<typeof applyScoreMode<ReturnType<typeof scoreOpportunity>>>; chain: ChainContext; stressTest: StressTestDto; expectedEdge: ExpectedEdgeDto | null; score: number };
      let best: Candidate | null = null;
      const incumbent = incumbents[strategy] ?? null;
      let held: Candidate | null = null;
      // The reported rejection is from the candidate that got furthest through the checks - the most informative "why not".
      let lastRejection: { reason: string; code: ReasonCode; stage: number } | null = null;
      const rejectionCounts = new Map<ReasonCode, number>();
      const fail = (reason: string, code: ReasonCode, stage: number) => {
        rejectionCounts.set(code, (rejectionCounts.get(code) ?? 0) + 1);
        if (!lastRejection || stage >= lastRejection.stage) lastRejection = { reason, code, stage };
      };

      // Calendars/diagonals are built across the two expiries, so they only use the nearest as the front leg.
      for (const c of profile.needsBackMonth ? chains.slice(0, 1) : chains) {
        // Unlimited-risk short volatility never goes through a high-impact event.
        if (c.highEvent && poorlyBounded(profile) && isShortVolatility(strategy) && !profile.requiresHolding) {
          fail(`High-impact event before expiry (${c.highEvent.name}) - unlimited-risk short volatility is blocked`, "EVENT_RISK", 5);
          continue;
        }
        const expiryReason = traderExpiryBlockReason(traderType, c.daysToExpiry, c === chains[0]);
        if (expiryReason) {
          fail(expiryReason, "USER_PREFERENCE", 1);
          continue;
        }
        const atmCacheKey = `${underlyingSymbol}:${c.expiry}`;
        const cachedAtm = atmStrikeCache.get(atmCacheKey);
        // An evaluation at an earlier time (replay / backtest) never inherits a strike chosen later.
        const atmAge = cachedAtm ? now.getTime() - cachedAtm.cachedAt : null;
        const preferredStrike = cachedAtm && atmAge !== null && atmAge >= 0 && atmAge < ATM_CACHE_TTL_MS ? cachedAtm.strike : undefined;
        const atmIndex = findAtmIndex(c.rows, indicators.ltp, preferredStrike);
        if (c.rows[atmIndex]) {
          atmStrikeCache.set(atmCacheKey, { strike: c.rows[atmIndex].strike, cachedAt: now.getTime() });
        }
        const strikeStep = strikeStepNear(c.rows, atmIndex);
        const emStepsOver = (years: number) => {
          const move = indicators.averageIv && years > 0 ? indicators.ltp * indicators.averageIv * Math.sqrt(years) : null;
          return move && strikeStep ? Math.max(1, Math.ceil(move / strikeStep)) : null;
        };
        // A directional trade closed early earns from the move during the hold (a 7-day swing, a same-day trade), so
        // strikes sized to that move are tried as well as those sized to the move to expiry. A range or volatility
        // structure earns from what happens by expiry - its strikes stay sized to that. No trader type: to expiry.
        const lean = strategyBias(strategy);
        const hold = traderType && (lean === "UP" || lean === "DOWN") ? holdingHorizon(traderType, strategy, c.expiryClose.getTime(), now.getTime()) : null;
        const holdEmSteps = hold && hold.model !== "EXPIRY" ? emStepsOver(hold.varianceYears) : null;
        const candidateContext = {
          emSteps: emStepsOver(Math.max(0, c.daysToExpiry) / 365),
          sentiment,
          deltaOffset: (optionType: "CE" | "PE", target: number) => offsetForDelta(c.rows, atmIndex, optionType, target, indicators.ltp, Math.max(0, c.daysToExpiry) / 365, underlyingSymbol, now.getTime()),
          levelSteps: levelStepsFor(c.rows, indicators.ltp, support, resistance, atmIndex),
        };

        const offsetCandidates = getOffsetCandidates(strategy, baseOffsets, candidateContext);
        if (holdEmSteps !== null && holdEmSteps !== candidateContext.emSteps) {
          const seen = new Set(offsetCandidates.map((offsets) => JSON.stringify(offsets)));
          for (const offsets of getOffsetCandidates(strategy, baseOffsets, { ...candidateContext, emSteps: holdEmSteps })) {
            if (!seen.has(JSON.stringify(offsets))) offsetCandidates.push(offsets);
          }
        }
        for (const candidateOffsets of offsetCandidates) {
          const candidateLegs = buildLegsForStrategy(strategy, c.rows, underlyingRef, c.expiry, candidateOffsets, liquidityFilters, backMonth, atmIndex);
          if (!candidateLegs) {
            {
              const noBack = profile.needsBackMonth && !backMonth;
              fail(noBack ? "No later expiry available for the back-month leg" : "No liquid, fresh, two-sided strike combination available", noBack ? "CONTRACT_UNAVAILABLE" : "LIQUIDITY_FAILURE", 0);
            }
            continue;
          }
          const legLot = candidateLegs[0]?.lotSize ?? 1;
          const candidatePayoff = computePayoff(strategy, candidateLegs, legLot, indicators.ltp, { averageIv: indicators.averageIv, daysToExpiry: c.daysToExpiry });

          // After realistic entry prices and round-trip costs, is there any edge left at all?
          if (candidatePayoff.netMaxProfit !== null && candidatePayoff.netMaxProfit !== undefined && candidatePayoff.netMaxProfit <= 0) {
            fail("Transaction costs and bid/ask spread consume the entire maximum profit", "PREMIUM_TOO_LOW", 1);
            continue;
          }
          const moveRejection = expectedMoveRejection(strategy, candidatePayoff, candidateLegs);
          if (moveRejection) {
            fail(moveRejection, codeForExpectedMove(moveRejection), 2);
            continue;
          }
          // A structure that pays only if held far longer than this user holds (radar list: splitByHolding).
          const holdReason = traderType
            ? holdingBlockReason(holdingOutlook(traderType, { strategy, legs: candidateLegs, spot: indicators.ltp, atmIv: indicators.averageIv }, now.getTime()), strategy)
            : null;
          if (holdReason) {
            fail(holdReason, "USER_PREFERENCE", 2);
            continue;
          }

          const stressTest = computeStressTest(strategy, candidateLegs, legLot, indicators.ltp, indicators.averageIv, now.getTime());
          // A multi-day hold that ends before expiry is judged on what closing it then is expected to return.
          // A same-day hold isn't: with no validated direction, the driftless expectation over minutes is just the
          // round trip's cost for every structure - that hold is judged on its odds and on whether a typical
          // favourable move covers the costs (holdingBlockReason, above).
          const firstExpiry = firstExpiryOf(candidateLegs);
          const candidateHold = traderType && firstExpiry !== null ? holdingHorizon(traderType, strategy, firstExpiry, now.getTime()) : null;
          const edgeHorizon: EdgeHorizon | null = candidateHold?.model === "SWING" ? { exitAt: candidateHold.exitAt, varianceYears: candidateHold.varianceYears, label: candidateHold.label } : null;
          const gate = evaluateStrategyGates({
            edgeHorizon,
            strategy,
            legs: candidateLegs,
            payoff: candidatePayoff,
            lotSize: legLot,
            spot: indicators.ltp,
            marketState,
            support,
            resistance,
            intradaySupport: technicalContext.intradaySupport ?? null,
            intradayResistance: technicalContext.intradayResistance ?? null,
            daysToExpiry: c.daysToExpiry,
            minutesToClose: toClose > 0 ? toClose : null,
            underlyingVelocityPctPerMin: indicators.intraday?.velocityPctPerMin ?? null,
            forecastVol,
            eventBeforeExpiry: c.highEvent?.name ?? null,
            eventMove: c.eventMove,
            similarCases,
            perTradeLossLimit: lossLimit,
            stressTest,
            now: now.getTime(),
          });
          if (gate) {
            fail(gate.reason, gate.code, 3);
            continue;
          }

          const candidateScored = applyScoreMode(scoreOpportunity({
            strategy,
            legs: candidateLegs.filter((leg) => leg.optionType !== "EQ"),
            payoff: candidatePayoff,
            regime,
            riskLevel: user?.riskLevel ?? "MODERATE",
            eventRisk: c.eventRisk,
            customWeights: config.scoringWeights,
            expiryMinDays: config.expirySweetSpotMinDays,
            expiryMaxDays: config.expirySweetSpotMaxDays,
            technicalContext,
            historicalPerformance,
            dataQualityScore: dataQuality.score,
            prediction,
            gatedWeights: { oiFlow: getFeatureWeight("OI_FLOW"), pcr: getFeatureWeight("PCR") },
            expiry: c.expiry,
            now,
          }));

          if (config.minLiquidityScore !== undefined && candidateScored.scoreBreakdown.liquidity < config.minLiquidityScore) {
            fail("Liquidity score below the configured minimum", "LIQUIDITY_FAILURE", 4);
            continue;
          }
          if (
            config.minRiskRewardRatio !== null &&
            config.minRiskRewardRatio !== undefined &&
            candidatePayoff.riskRewardRatio !== null &&
            candidatePayoff.riskRewardRatio < config.minRiskRewardRatio
          ) {
            fail(`Risk/reward below the configured minimum (${config.minRiskRewardRatio})`, "RISK_REWARD_TOO_LOW", 4);
            continue;
          }

          // §56: within a strategy, the strike/expiry combination with the best expected edge per unit of risk wins.
          const expectedEdge = computeExpectedEdge({ strategy, legs: candidateLegs, payoff: candidatePayoff, lotSize: legLot, spot: indicators.ltp, forecastVol, stressTest, now: now.getTime(), horizon: edgeHorizon });
          const candidate: Candidate = { legs: candidateLegs, payoff: candidatePayoff, scored: candidateScored, chain: c, stressTest, expectedEdge, score: candidateScored.score };
          if (incumbent && structureKeyFor(candidateLegs) === incumbent.structureKey) held = candidate;
          if (!best || compareOpportunities(candidate, best) < 0) {
            best = candidate;
          }
        }
      }

      if (!best) {
        const failure = lastRejection as { reason: string; code: ReasonCode; stage: number } | null;
        reject(strategy, (failure?.reason ?? "No valid strike combination") + otherRejectionsNote(rejectionCounts, failure?.code), failure?.code ?? "CONTRACT_UNAVAILABLE");
        continue;
      }
      const choice = chooseStructure(best, held, incumbent, now.getTime(), (candidate) => structureKeyFor(candidate.legs));
      best = choice.pick;
      const { legs, payoff, scored, chain: picked, stressTest, expectedEdge } = best;
      const legLot = legs[0]?.lotSize ?? 1;

      // Risk wins over signal.
      const riskCheck = riskContext ? portfolioRiskService.evaluateRisk(riskContext, underlyingSymbol, indicators.ltp, payoff, payoff.netGreeks) : undefined;
      // Account limits gate only when enforced; otherwise the check is attached for information and the setup stands on the instrument alone.
      const accountRisk = env.risk.enforceAccountLimits ? riskCheck : undefined;
      if (accountRisk?.status === "BLOCKED") {
        reject(strategy, `Risk limits: ${accountRisk.reasons.join("; ")}`, "PORTFOLIO_RISK");
        continue;
      }
      if (profile.requiresRiskApproval && riskCheck?.status !== "PASSED") {
        reject(strategy, `Needs a PASSED risk check (was ${riskCheck?.status ?? "not run"}): ${riskCheck?.reasons.join("; ") ?? ""}`, "PORTFOLIO_RISK");
        continue;
      }
      // §53 - daily / strategy / expiry / underlying budgets across the trades the user is actually in.
      const budget = evaluateRiskBudget(
        openTrades.map((trade) => ({ underlyingSymbol: trade.underlyingSymbol, strategy: trade.strategy, expiry: trade.expiry, maxLoss: trade.maxLoss, openedAt: trade.openedAt })),
        { underlyingSymbol, strategy, expiry: picked.expiry, maxLoss: payoff.netMaxLoss ?? payoff.maxLoss },
        now,
        { dailyMaxLoss: capitalRiskLimits(user?.riskLevel, user?.accountCapital)?.daily ?? null }
      );
      if (budget.length) {
        reject(strategy, `Risk budget: ${budget.join("; ")}`, "RISK_BUDGET_EXCEEDED");
        continue;
      }
      // V2.3 VAL-05 consolidated view: combined 10% stress, margin use, overnight and settlement exposure (open positions only).
      const intradayUser = user?.traderType === "INTRADAY_TRADER" || user?.traderType === "SCALPER";
      const consolidated = candidateBreaches(
        openViewPositions,
        { underlyingSymbol, strategy, expiry: picked.expiry, maxLoss: payoff.netMaxLoss ?? payoff.maxLoss, stress: stressFromScenarios(payoff.stressScenarios), marginRequired: payoff.marginRequired ?? null, openedAt: now,
          legs: legs.filter((leg) => leg.optionType !== "EQ" && !leg.existingPosition).map((leg) => ({ optionType: leg.optionType, strike: leg.strike, units: leg.lotSize, expiry: leg.expiry })), intraday: intradayUser },
        { availableMargin: riskContext?.availableMargin ?? null, now }
      );
      if (consolidated.length) {
        reject(strategy, `Portfolio risk: ${consolidated.join("; ")}`, "PORTFOLIO_RISK");
        continue;
      }

      let status: "EMERGING" | "WATCH" | "READY" = scoreStatus(scored.score, readyCutoff, watchCutoff);
      // READY requires good data, a confirmed risk check, known Greeks, a
      // live prediction and no safe-mode hold - anything unverified can be
      // watched, not acted on.
      if (
        status === "READY" &&
        (dataQuality.score < env.market.readyDataQuality || accountRisk?.status === "UNAVAILABLE" || !payoff.netGreeks || !safeMode.allowReady)
      ) {
        status = "WATCH";
      }
      // Conflicting evidence, an unconfirmed direction change, a weakening
      // range or an event in progress can hold a setup back - never push it forward (Parts 18, 26).
      const heldBack: string[] = [];
      const lean = strategyBias(strategy);
      if (signals?.conflictLevel === "HIGH" && lean !== "HEDGE") heldBack.push(`High signal conflict: ${signals.conflicts.join("; ")}`);
      if (signals?.trajectory && isCandidate(signals.trajectory.state) && (lean === "UP" || lean === "DOWN")) heldBack.push(`Direction change not yet confirmed (${signals.trajectory.state})`);
      if (signals?.paused.active) heldBack.push(`Event in progress: ${signals.paused.event}`);
      // Don't recommend entering a non-event setup that the monitor would tell you to review-exit at once (§26).
      // Horizon-aware: a trader who will be flat before the event starts (a scalper out in minutes, an intraday
      // trader out by the close) is not exposed to it, so it is not held back. Only hold back those whose holding
      // horizon actually reaches the event - the same horizon the monitor uses (holdExitAt), so entry and monitor
      // stay in step. No trader type / unknown horizon: treat as held through the event (conservative).
      const eventFirstExpiry = firstExpiryOf(legs);
      const eventHold = traderType && eventFirstExpiry !== null ? holdingHorizon(traderType, strategy, eventFirstExpiry, now.getTime()) : null;
      const heldThroughEvent = !eventHold || eventHold.exitAt >= new Date(imminentHighEvent?.startDate ?? 0).getTime();
      if (imminentHighEvent && lean !== "VOLATILITY" && heldThroughEvent) {
        const startsIst = new Date(imminentHighEvent.startDate).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
        heldBack.push(`High-impact event before expiry is imminent (${imminentHighEvent.name}, starts ${startsIst} IST) - wait until after it rather than enter now and be told to review the exit`);
      }
      if (pendingVeto) heldBack.push(`Direction read turned unclear - confirming before dropping it (${pendingVeto})`);
      const sector = signals?.sector;
      if (sector && Math.abs(sector.medianChangePercent) >= STRONG_SECTOR_MOVE_PERCENT && ((lean === "UP" && sector.direction === "DOWN") || (lean === "DOWN" && sector.direction === "UP"))) {
        heldBack.push(`${sector.sector} sector moving strongly against this setup (median ${sector.medianChangePercent}%, ${Math.round(sector.breadth * 100)}% of peers up)`);
      }
      if (benchmarkTrend && ((lean === "UP" && BEAR_TRENDS.includes(benchmarkTrend)) || (lean === "DOWN" && BULL_TRENDS.includes(benchmarkTrend)))) {
        heldBack.push(`Broad market (${BENCHMARK_INDEX}) is ${regimeLabel(benchmarkTrend)} on the daily trend - against this ${lean === "UP" ? "bullish" : "bearish"} setup`);
      }
      // Radar spec §1: an index direction that market breadth doesn't confirm is watched, not traded.
      const breadthIssue = isIndexUnderlying ? marketService.breadthConflict(lean, breadth) : null;
      if (breadthIssue) heldBack.push(breadthIssue);
      if (structure.state.startsWith("BREAKOUT_WARNING") && lean === "NEUTRAL") heldBack.push(`Range conditions weakening - wait for breakout confirmation (${structure.detail})`);
      // V2.3 central validation engine: every opportunity carries its strategy's trading status; under
      // VALIDATION_GATE=ENFORCE an unvalidated strategy is held at WATCH (STRATEGY_NOT_VALIDATED).
      const validation = optionsValidation({
        strategy,
        verdict: await getVerdictFor(strategy, scopeOf(underlyingSymbol), horizonForTraderType(traderType)),
        now: now.getTime(),
        researchOnly: policyBlock(strategy, parseStrategyPolicy(env.optionsV2?.strategyPolicy)),
        real: await getRealEvidenceFor(strategy, scopeOf(underlyingSymbol), horizonForTraderType(traderType)).catch(() => null),
      });
      const validationHeld = validationHold(validation);
      if (validationHeld) heldBack.push(validationHeld);
      // Never READY at the plan's own exit: a sold option already near its 0.40-delta exit would say "exit" right after the buy.
      const shortDelta = entryShortDelta({ strategy, exitPlan: { kind: payoff.netPremium > 0 ? "CREDIT" : "DEBIT" }, legs });
      if (shortDelta !== null && shortDelta > SHORT_DELTA_CLEAR) heldBack.push(`Sold option's delta is already ${shortDelta} (max ${SHORT_DELTA_CLEAR} to enter) - the plan exits past ${SHORT_DELTA_EXIT}, so it could tell you to exit right after buying`);
      // VALIDATION_GATE=TODAY: once every live check passes the setup is followed on paper, and is READY only while
      // it is in profit after charges today.
      const passedRules = status === "READY" && heldBack.length === 0;
      if (validationGateMode() === "TODAY" && passedRules) {
        const today = todayCheck(optionTodayKey(underlyingSymbol, strategy), optionTodayLegs(legs), (key) => {
          const tick = getCurrentTick(key);
          return tick && !isTickStale(tick, TODAY_QUOTE_MAX_AGE_MS) ? tick : null;
        }, now.getTime());
        if (!today.ok) heldBack.push(`TODAY_NOT_IN_PROFIT: ${today.detail}`);
      }
      // AI second check of what passed the live rules: it can hold a setup back, never push one forward.
      const headlines = passedRules ? headlinesFor(underlyingSymbol, now.getTime()) : [];
      const ai = passedRules
        ? aiReview({
            key: `OPTIONS|${underlyingSymbol}|${strategy}`,
            market: "OPTIONS",
            underlying: underlyingSymbol,
            strategy,
            side: lean,
            ruleStatus: heldBack.length ? "WATCH" : "READY",
            referencePrice: indicators.ltp,
            newsAt: headlines[0]?.seenAt ?? null,
            facts: () => ({
              headlines: headlines.map(({ title, at }) => ({ title, at })),
              spot: indicators.ltp, dayChangePercent: indicators.priceChangePercent, putCallRatio: indicators.putCallRatio, indiaVix: indicators.indiaVix,
              marketState: marketState?.state, sentiment: regime.sentiment, support, resistance, broadMarketTrend: benchmarkTrend,
              prediction: prediction ? { direction: prediction.direction, probabilityUp: prediction.probabilityUp, summary: prediction.summary } : null,
              conflicts: signals?.conflicts ?? [], sectorMove: sector ? { sector: sector.sector, medianChangePercent: sector.medianChangePercent } : null,
              eventBeforeExpiry: picked.eventRisk, expiry: picked.expiry,
              legs: legs.map((leg) => ({ action: leg.action, type: leg.optionType, strike: leg.strike })),
              netRewardRisk: payoff.riskRewardRatio, breakevens: payoff.breakevens,
            }),
          })
        : null;
      if (ai?.applied && ai.verdict !== "READY") heldBack.push(`AI check says ${ai.verdict === "AVOID" ? "avoid" : "wait"}: ${ai.reason}`);
      if (status === "READY" && heldBack.length) status = "WATCH";

      const invalidationLevels = invalidationLevelsFor(strategy, legs, payoff, supportResistance, prediction);
      const invalidationConditions = buildInvalidationConditions(strategy, legs, regime, invalidationLevels, prediction);
      invalidationConditions.unshift(`Market state changes from ${regimeLabel(marketState.state)} against this structure`);
      // Radar spec §13: overall LOW (at least two of direction / volatility / execution disagree) never reaches the user.
      const levels = confidenceLevels({ strategy, prediction, marketState, executionScore: scored.confidence?.execution ?? null });
      if (levels.overall === "LOW") {
        reject(strategy, `Overall confidence LOW (direction ${levels.direction}, volatility ${levels.volatility}, execution ${levels.execution})`, "LOW_CONFIDENCE");
        continue;
      }
      // Radar spec §§8-9: a setup that can't be sized safely (not even one lot inside the risk budget / capital) is rejected.
      const sizing = positionSizingFor({
        riskPerLot: payoff.netMaxLoss ?? payoff.maxLoss,
        capitalPerLot: payoff.marginRequired ?? (payoff.netPremium < 0 ? -payoff.netPremium : null),
        riskBudget: lossLimit,
        accountCapital: user?.accountCapital ?? null,
        maxRiskPerTradePercent: user?.maxRiskPerTradePercent ?? null,
        riskLevel: user?.riskLevel ?? null,
      });
      if (sizing.maxLots === 0) {
        reject(strategy, `No safe position size: ${sizing.basis}`, "INSUFFICIENT_CAPITAL");
        continue;
      }
      // The same structure as the radar row is shown with the radar's grade: a setup sitting on a grade boundary
      // must not read Low on the radar and Medium on its own page seconds later (and skip the Low-grade warning).
      const sameAsRadar = fromRadarView && incumbent?.shownGrade && structureKeyFor(legs) === incumbent.structureKey;
      const grade = sameAsRadar ? incumbent!.shownGrade! : opportunityGrade({ levels, payoff, expectedEdge, legs, dataQualityStatus: regime.dataQuality?.status ?? null });
      const lowGrade = lowGradeHold(grade);
      if (lowGrade) {
        heldBack.push(lowGrade);
        if (status === "READY") status = "WATCH";
      }
      let recommendationState = recommendationStateFor(status, heldBack, Boolean(signals?.paused.active));
      // Same structure as the radar row: hold back to WATCH if radar is still confirming, but never overwrite a fresh
      // local safety/risk downgrade back to READY from stale cached incumbent QUALIFIED state.
      if (fromRadarView && incumbent?.shownState && structureKeyFor(legs) === incumbent.structureKey) {
        if (status === "READY" && incumbent.shownState !== "QUALIFIED") {
          recommendationState = incumbent.shownState as RecommendationState;
          status = "WATCH";
        }
      }
      const validUntil = new Date(now.getTime() + OPPORTUNITY_TTL_MS).toISOString();
      opportunities.push({
        strategy,
        legs,
        reason: explainStrategy(strategy, underlyingSymbol, regime, payoff, prediction, marketState),
        payoff,
        eventRisk: picked.eventRisk,
        status,
        netGreeks: payoff.netGreeks,
        probabilityOfProfit: payoff.probabilityOfProfit,
        supportResistance,
        riskCheck,
        invalidationLevels,
        similarCases,
        quality: opportunityQuality({ payoff, riskCheck: accountRisk, similarCases }, indicators.ltp),
        heldBack: heldBack.length ? heldBack : undefined,
        ...(ai ? { aiReview: ai } : {}),
        invalidationConditions,
        expiry: picked.expiry,
        recommendationState,
        pendingChallenger: choice.pendingChallenger,
        radarStatus: opportunityRadarStatus(recommendationState),
        ...(shortTermOnly.has(strategy) ? { shortTermOnly: true } : {}),
        entryTrigger: entryTriggerFor({ state: recommendationState, heldBack, score: scored.score, readyCutoff, validUntil }),
        positionSizing: sizing,
        confidenceLevels: levels,
        grade,
        exitPlan: buildExitPlan({ strategy, legs, payoff, lotSize: legLot, spot: indicators.ltp, support, resistance, expiry: picked.expiry, now: now.getTime(), traderType }),
        stressTest,
        expectedEdge,
        validUntil,
        ...scored,
        ...(playbook.length ? { bestFit: bestFitFor(playbook, strategy, String(picked.expiry).slice(0, 10)) } : {}),
        ...(validationLabel(validation) ? { validation: validationLabel(validation)! } : {}),
      });
    }

    rankOpportunities(opportunities);
    assignSetupRoles(opportunities);

    if (opportunities.length === 0) {
      const reasons = [...new Set(rejectedStrategies.map((item) => `${STRATEGY_LABELS[item.strategy]}: ${item.reason}`))];
      const response = result(
        [],
        `${underlyingSymbol} is ${regimeLabel(marketState.state)} but no suitable option structure passes every check - ${reasons.join(" | ") || "not enough liquid strikes"}.`,
        "NO_STRATEGY_PASSES"
      );
      // Radar spec §4: no option structure passed - a stock may still be expressed in cash, with its own stop and sizing.
      const spotTick = underlyingKey ? marketService.getCurrentTick(underlyingKey) : undefined;
      const capital = user?.accountCapital ?? null;
      // Swing rules (swingRules.ts): Nifty's 200-day filter and 3-month relative strength come from its daily trend.
      const benchmark = await niftyDailyTrend(isIndexUnderlying);
      const equitySetup = evaluateEquitySetup({
        symbol: underlyingSymbol,
        isIndex: isIndexUnderlying,
        state: marketState.state,
        blocked: Boolean(marketState.blocked),
        spot: indicators.ltp,
        bid: spotTick?.bid ?? null,
        ask: spotTick?.ask ?? null,
        support,
        resistance,
        atrPercent: technicalContext.atrPercent ?? null,
        dataQualityScore: dataQuality.score,
        readyDataQuality: env.market.readyDataQuality,
        highEvent: topEvent?.riskLevel === "HIGH" ? topEvent.name : null,
        minRiskReward: config.minRiskRewardRatio ?? 1.5,
        riskBudget: capital ? Math.min(lossLimit, (capital * (user?.maxRiskPerTradePercent ?? 1)) / 100) : lossLimit,
        accountCapital: capital,
        trendTemplate: trendTemplate(technicalContext.trend),
        marketAbove200: marketAbove200(benchmark),
        relativeStrength: relativeStrength(technicalContext.trend, benchmark),
        gapAndGo: technicalContext.trend?.gapAndGo ?? null,
        maxPositionPercent: env.market.equityMaxPositionPercent,
        chargesFor: (entry, shares) =>
          estimateTransactionCost([{ action: "BUY", optionType: "EQ", strike: 0, expiry: "", instrumentKey: underlyingKey ?? "", symbol: underlyingSymbol, ltp: entry, bid: null, ask: null, volume: null, oi: null, lotSize: 1, entryPrice: entry }], shares),
      });
      response.equitySetup = equitySetup;
      response.radarStatus = overallStatusWithEquity(response.radarStatus, equitySetup);
      return response;
    }

    return result(opportunities, null);
  } catch (error) {
    // Expected while a symbol has no live price yet - see marketRegime.service.ts. Real failures stay errors.
    if (error instanceof NotFoundError) logger.debug({ underlyingSymbol, reason: error.message }, "Option opportunity not available");
    else logger.error({ error, underlyingSymbol }, "Failed to find option opportunity");
    throw error;
  }
}
