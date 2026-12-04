import type { RiskLevel } from "@prisma/client";
import type { MarketRegimeDto, MarketSentiment } from "../models/marketRegime.model.js";
import type { ConfidenceBreakdownDto, EventRiskDto, PayoffDto, ScoreBreakdownDto, StrategyLegDto, StrategyType } from "../models/strategy.model.js";
import type { ScoringWeightsConfig } from "../models/adminConfig.model.js";
import type { TechnicalContextDto } from "../models/technicalContext.model.js";
import type { HistoricalWinRateStats } from "./performanceAnalytics.service.js";
import { STRATEGY_CATALOG, isShortVolatility, strategyBias } from "./strategyCatalog.js";
import type { PredictionDto } from "../models/prediction.model.js";

/**
 * 0-10: a strategy whose lean matches the prediction's direction earns up to
 * a tenth of that prediction's confidence. Contradicting setups are rejected
 * before scoring (strategy.service), so there's no negative branch here.
 */
function predictionAlignmentScore(strategy: StrategyType, prediction: PredictionDto | null | undefined): number {
  if (!prediction) return 0;
  const lean = strategyBias(strategy);
  const matches =
    (lean === "UP" && prediction.direction === "UP") ||
    (lean === "DOWN" && prediction.direction === "DOWN") ||
    (lean === "NEUTRAL" && prediction.direction === "NEUTRAL");
  return matches ? round(prediction.directionConfidence / 10) : 0;
}

const RISK_ORDER: Record<RiskLevel, number> = { CONSERVATIVE: 0, MODERATE: 1, AGGRESSIVE: 2 };
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const round = (value: number) => Math.round(value * 100) / 100;

function isBullish(sentiment: MarketSentiment): boolean {
  return sentiment === "STRONG_BULLISH" || sentiment === "BULLISH" || sentiment === "MILD_BULLISH";
}

function isBearish(sentiment: MarketSentiment): boolean {
  return sentiment === "STRONG_BEARISH" || sentiment === "BEARISH" || sentiment === "MILD_BEARISH";
}

/**
 * How strongly the option chain's OI structure (Put/Call Ratio) confirms
 * the regime's directional sentiment - follows marketRegime.service.ts's
 * classifySentiment convention (low PCR reads bullish, high PCR reads
 * bearish; see its own comments for why). Neutral sentiment or a missing
 * PCR both return a flat neutral score - OI skew isn't a meaningful
 * confidence signal without a direction to confirm.
 */
function oiStructureScore(regime: MarketRegimeDto, w: ScoringWeightsConfig | null | undefined, gated: { oiFlow: number; pcr: number }): number {
  // Gated (audit OI-4/OI-5): contributes nothing until the underlying
  // interpretation has a validated, applied weight.
  const flowAvailable = regime.indicators.oiFlowRatio !== undefined;
  const gate = flowAvailable ? gated.oiFlow : gated.pcr;
  if (!(gate > 0)) return 0;
  return round(Math.min(1, gate) * rawOiStructureScore(regime, w));
}

function rawOiStructureScore(regime: MarketRegimeDto, w?: ScoringWeightsConfig | null): number {
  const maxPoints = w?.oiStructureMaxPoints ?? 10;
  const multiplier = w?.oiStructureMultiplier ?? 20;
  const neutralPoints = w?.oiStructureNeutralPoints ?? round(maxPoints * 0.3);

  // Static PCR already shapes the sentiment tier (classifySentiment), so
  // scoring it again here would count the same information twice. This
  // factor uses today's OI *flow* near the money instead - who is writing
  // now - which is independent of the level. PCR is only a fallback for
  // callers that don't supply flow (it then can't also be in sentiment's
  // confirmation, so the overlap is bounded to this one factor).
  const flow = regime.indicators.oiFlowRatio;
  if (flow !== undefined) {
    if (flow === null || (!isBullish(regime.sentiment) && !isBearish(regime.sentiment))) {
      return round(neutralPoints);
    }
    const aligned = isBullish(regime.sentiment) ? flow : -flow;
    return round(clamp(aligned * multiplier * 0.5, 0, maxPoints));
  }

  const pcr = regime.indicators.putCallRatio;
  if (pcr === null || (!isBullish(regime.sentiment) && !isBearish(regime.sentiment))) {
    return round(neutralPoints);
  }

  const deviation = isBullish(regime.sentiment) ? clamp(1 - pcr, 0, 0.5) : clamp(pcr - 1, 0, 0.5);
  return round(clamp(deviation * multiplier, 0, maxPoints));
}

export { isShortVolatility };

/**
 * IV positioning (rulebook Parts 8-9): IV relative to realized volatility,
 * not "high IV = sell, low IV = buy" on the absolute level. IV/RV of 1.4+
 * means premium is rich (good for sellers); 0.8 or less means cheap (good for
 * buyers). Falls back to the absolute-IV heuristic only when there is no
 * realized-volatility history.
 */
function ivPositioningScore(
  strategy: StrategyType,
  iv: number | null,
  realizedVolatility: number | null | undefined,
  w?: ScoringWeightsConfig | null
): number {
  if (iv === null) return 7;
  const shortVol = isShortVolatility(strategy);

  if (realizedVolatility && realizedVolatility > 0) {
    const richness = clamp((iv / realizedVolatility - 0.8) / 0.6, 0, 1); // 0 at IV/RV 0.8, 1 at 1.4
    return round(3 + 12 * (shortVol ? richness : 1 - richness));
  }

  const highIvMult = w?.ivPositioningHighIvMultiplier ?? 60;
  const lowIvMult = w?.ivPositioningLowIvMultiplier ?? 35;
  return shortVol ? clamp(iv * highIvMult, 3, 15) : clamp(15 - iv * lowIvMult, 3, 15);
}

/**
 * Rewards a directional strategy whose realized multi-week price trend
 * (technicalContext.mediumTermChangePercent) actually agrees with the
 * regime's sentiment, and rewards a neutral/range strategy for the
 * *absence* of a strong underlying trend - a straddle/condor wants a
 * genuinely range-bound tape, not one that merely looks calm today.
 * Missing candle history (no context yet) is neutral, never a penalty.
 */
function trendStrengthScore(
  regime: MarketRegimeDto,
  technicalContext: TechnicalContextDto | null | undefined,
  w?: ScoringWeightsConfig | null
): number {
  const maxPoints = w?.trendStrengthMaxPoints ?? 10;
  const multiplier = w?.trendStrengthMultiplier ?? 8;
  const neutralPoints = w?.trendStrengthNeutralPoints ?? round(maxPoints * 0.3);

  const change = technicalContext?.mediumTermChangePercent;
  if (change === null || change === undefined) {
    return round(neutralPoints);
  }

  if (!isBullish(regime.sentiment) && !isBearish(regime.sentiment)) {
    return round(clamp(maxPoints - Math.abs(change) * multiplier, 0, maxPoints));
  }

  const aligned = isBullish(regime.sentiment) ? change : -change;
  return round(clamp(Math.max(0, aligned) * multiplier, 0, maxPoints));
}

/**
 * More room between spot and the nearest daily-chart swing high/low
 * (technicalContext.distanceToNearestLevelPercent) means less immediate
 * risk of the trade thesis being invalidated by a bounce off a level right
 * at entry. Sitting on top of a known level scores low regardless of
 * direction - a breakout or a reversal are both live outcomes there.
 */
function supportResistanceScore(technicalContext: TechnicalContextDto | null | undefined, w?: ScoringWeightsConfig | null): number {
  const maxPoints = w?.supportResistanceMaxPoints ?? 10;
  const multiplier = w?.supportResistanceMultiplier ?? 4;
  const neutralPoints = w?.supportResistanceNeutralPoints ?? round(maxPoints * 0.5);

  const distance = technicalContext?.distanceToNearestLevelPercent;
  if (distance === null || distance === undefined) {
    return round(neutralPoints);
  }

  return round(clamp(distance * multiplier, 0, maxPoints));
}

/**
 * Checks whether the short-term (intraday) and medium-term (multi-week)
 * price trend both point the same way as the regime's sentiment - full
 * points when both agree, half when only one does. For neutral sentiment,
 * "alignment" means both timeframes being flat (no conflicting trend
 * brewing underneath an apparently range-bound tape).
 */
function multiTimeframeAlignmentScore(
  regime: MarketRegimeDto,
  technicalContext: TechnicalContextDto | null | undefined,
  w?: ScoringWeightsConfig | null
): number {
  const points = w?.multiTimeframeAlignmentPoints ?? 8;
  const neutralPoints = w?.multiTimeframeAlignmentNeutralPoints ?? round(points * 0.375);

  // Medium-term trend is already scored by trendStrength - only the
  // short-term (multi-day hourly) direction is new information here, so
  // that's all this factor looks at. Counting medium again would double it.
  const short = technicalContext?.shortTermChangePercent;
  if (short === null || short === undefined) {
    return round(neutralPoints);
  }

  if (!isBullish(regime.sentiment) && !isBearish(regime.sentiment)) {
    return round(Math.abs(short) < 0.3 ? points : neutralPoints * 0.5);
  }

  const bull = isBullish(regime.sentiment);
  const shortAligned = bull ? short > 0 : short < 0;
  return round(shortAligned ? points : 0);
}

/**
 * PRD §12 explicitly lists Greeks as a Confidence Engine input - this is
 * where they actually feed the score (previously they were only computed
 * and displayed, never scored). Two checks on the position's *net* Greeks:
 * - Delta: for a directional strategy, net delta should point the same way
 *   as the regime's sentiment (a "bullish" spread with near-zero or
 *   negative delta is a red flag); for a neutral strategy, delta should sit
 *   near zero (that's the point of a neutral structure).
 * - Theta: a net-credit position wants positive theta (time decay paid to
 *   the position); a net-debit position is inherently theta-negative, so
 *   it's scored on how small that bleed is relative to the premium at risk,
 *   not on the sign.
 */
function greeksAlignmentScore(payoff: PayoffDto, regime: MarketRegimeDto, w?: ScoringWeightsConfig | null): number {
  const maxPoints = w?.greeksAlignmentMaxPoints ?? 10;
  const deltaWeight = w?.greeksDeltaWeight ?? 0.6;
  const thetaWeight = 1 - deltaWeight;

  const netGreeks = payoff.netGreeks;
  if (!netGreeks) {
    return round(maxPoints * 0.5);
  }

  const neutral = !isBullish(regime.sentiment) && !isBearish(regime.sentiment);
  const deltaScale = w?.greeksDeltaScale ?? 20;

  const deltaFraction = neutral
    ? clamp(1 - Math.min(1, Math.abs(netGreeks.delta) / (w?.greeksNeutralDeltaBand ?? deltaScale)), 0, 1)
    : clamp((isBullish(regime.sentiment) ? netGreeks.delta : -netGreeks.delta) / deltaScale, 0, 1);

  // Absolute rupee/day scales, not a ratio to net premium - a near-zero-cost
  // spread (net premium close to 0) would otherwise make the bleed ratio
  // blow up over a tiny denominator and swing the score on noise rather
  // than a real difference in time decay.
  const isCredit = payoff.netPremium > 0;
  const thetaFraction = isCredit
    ? clamp(netGreeks.theta / (w?.greeksThetaCreditScale ?? 50), 0, 1)
    : clamp(1 - Math.max(0, -netGreeks.theta) / (w?.greeksThetaDebitScale ?? 200), 0, 1);

  return round(clamp((deltaFraction * deltaWeight + thetaFraction * thetaWeight) * maxPoints, 0, maxPoints));
}

/**
 * A bounded nudge from this exact strategy+regime combination's own
 * historical win rate (performanceAnalytics.service.ts's
 * getHistoricalWinRate, fed by PRD §26/27's OpportunitySnapshot outcome
 * evaluation). Zero - not a guess - until there are enough closed trades to
 * say anything; a handful of snapshots shouldn't swing live scoring.
 */
function historicalPerformanceAdjustment(
  historicalPerformance: HistoricalWinRateStats | null | undefined,
  w?: ScoringWeightsConfig | null
): number {
  const minSampleSize = w?.historicalPerformanceMinSampleSize ?? 8;
  const maxAdjustment = w?.historicalPerformanceMaxPoints ?? 8;
  const multiplier = w?.historicalPerformanceMultiplier ?? 0.3;

  if (!historicalPerformance || historicalPerformance.sampleSize < minSampleSize) {
    return 0;
  }

  return round(clamp((historicalPerformance.winRatePercent - 50) * multiplier, -maxAdjustment, maxAdjustment));
}

function liquidityScore(legs: StrategyLegDto[], customWeights?: ScoringWeightsConfig | null): number {
  const maxSpreadPoints = customWeights?.liquidityMaxSpreadPoints ?? 10;
  const spreadMultiplier = customWeights?.liquiditySpreadMultiplier ?? 100;
  const volWeight = customWeights?.liquidityActivityVolumeWeight ?? 1.5;
  const oiWeight = customWeights?.liquidityActivityOiWeight ?? 1.0;

  const scores = legs.map((leg) => {
    const spread = leg.bid !== null && leg.ask !== null && leg.ltp > 0 ? (leg.ask - leg.bid) / leg.ltp : 0.1;
    const spreadPoints = clamp(maxSpreadPoints - spread * spreadMultiplier, 0, maxSpreadPoints);
    // A corrupt count (negative / NaN) is no activity at all, not a NaN that poisons the score.
    const count = (value: number | null | undefined) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
    const activityPoints = clamp(Math.log10(1 + count(leg.volume)) * volWeight + Math.log10(1 + count(leg.oi)) * oiWeight, 0, 10);
    return spreadPoints + activityPoints;
  });
  return scores.length ? scores.reduce((sum, value) => sum + value, 0) / scores.length : 0;
}

export function scoreOpportunity(input: {
  strategy: StrategyType;
  legs: StrategyLegDto[];
  payoff: PayoffDto;
  regime: MarketRegimeDto;
  riskLevel: RiskLevel;
  eventRisk: EventRiskDto | null;
  now?: Date;
  customWeights?: ScoringWeightsConfig | null;
  expiryMinDays?: number;
  expiryMaxDays?: number;
  /** Trend/support-resistance/multi-timeframe context (technicalContext.service.ts). Omit or pass null when unavailable - every factor derived from it degrades to a neutral score, never a penalty. */
  technicalContext?: TechnicalContextDto | null;
  /** This strategy+regime combination's own historical win rate (performanceAnalytics.service.ts's getHistoricalWinRate). Omit or pass null when unavailable. */
  historicalPerformance?: HistoricalWinRateStats | null;
  /** 0-1 from marketRegime's data-quality model; the final score is scaled by it. Omit = assume complete data (unit tests). */
  dataQualityScore?: number;
  /** Independent-evidence prediction - rewards strategies whose lean it supports. */
  prediction?: PredictionDto | null;
  /** Validated weights for gated OI features (featureWeights.service). Omitted = 0 = no influence. */
  gatedWeights?: { oiFlow: number; pcr: number };
  /** The expiry this structure actually uses (defaults to the nearest). */
  expiry?: string | null;
}): { score: number; scoreBreakdown: ScoreBreakdownDto; confidence: ConfidenceBreakdownDto } {
  const { strategy, legs, payoff, regime, riskLevel, eventRisk, customWeights, technicalContext, historicalPerformance } = input;
  const w = customWeights;

  const regimeClarity =
    regime.condition === "BREAKOUT" || regime.condition === "TRENDING"
      ? (w?.regimeClarityTrendingBreakout ?? 20)
      : regime.condition === "UNCERTAIN"
      ? (w?.regimeClarityUncertain ?? 0)
      : (w?.regimeClarityRangeHighLowVol ?? 14);

  const liquidity = liquidityScore(legs, w);
  const ivPositioning = ivPositioningScore(strategy, regime.indicators.averageIv, technicalContext?.realizedVolatility, w);

  const vix = regime.indicators.indiaVix;
  const vixBase = w?.vixAdjustmentBase ?? 14;
  const vixSlope = w?.vixAdjustmentSlope ?? 0.5;
  const vixAdjustment = vix === null || !Number.isFinite(vix) ? 5 : clamp(10 - Math.max(0, vix - vixBase) * vixSlope, 0, 10);

  const expiryText = input.expiry ?? regime.indicators.nearestExpiry;
  const expiry = expiryText ? new Date(expiryText) : null;
  const days = expiry ? (expiry.getTime() - (input.now ?? new Date()).getTime()) / 86_400_000 : 0;
  const minDays = input.expiryMinDays ?? 7;
  const maxDays = input.expiryMaxDays ?? 35;

  const expirySweetSpot =
    days >= minDays && days <= maxDays
      ? (w?.expirySweetSpotPoints ?? 10)
      : days > 2 && days <= 60
      ? (w?.expiryMediumPoints ?? 6)
      : (w?.expiryLowPoints ?? 2);

  const rrMult = w?.riskRewardMultiplier ?? 5;
  const riskRewardScore = payoff.riskRewardRatio === null ? 8 : clamp(payoff.riskRewardRatio * rrMult, 0, 15);

  const penLow = w?.eventPenaltyLow ?? -2;
  const penMed = w?.eventPenaltyMedium ?? -7;
  const penHigh = w?.eventPenaltyHigh ?? -15;
  const eventRiskPenalty = eventRisk ? ({ LOW: penLow, MEDIUM: penMed, HIGH: penHigh } as const)[eventRisk.riskLevel] : 0;

  const distance = Math.abs(RISK_ORDER[riskLevel] - RISK_ORDER[STRATEGY_CATALOG[strategy].riskTier]);
  const matchPts = w?.riskLevelAlignmentMatch ?? 10;
  const closePts = w?.riskLevelAlignmentClose ?? 0;
  const farPts = w?.riskLevelAlignmentFar ?? -10;
  const riskLevelAdjustment = distance === 0 ? matchPts : distance === 1 ? closePts : farPts;

  const oiStructure = oiStructureScore(regime, w, { oiFlow: input.gatedWeights?.oiFlow ?? 0, pcr: input.gatedWeights?.pcr ?? 0 });
  const trendStrength = trendStrengthScore(regime, technicalContext, w);
  const supportResistance = supportResistanceScore(technicalContext, w);
  const multiTimeframeAlignment = multiTimeframeAlignmentScore(regime, technicalContext, w);
  const historicalPerformanceScore = historicalPerformanceAdjustment(historicalPerformance, w);
  const greeksAlignment = greeksAlignmentScore(payoff, regime, w);
  const predictionAlignment = predictionAlignmentScore(strategy, input.prediction);

  const scoreBreakdown: ScoreBreakdownDto = {
    regimeClarity,
    liquidity: round(liquidity),
    ivPositioning: round(ivPositioning),
    vixAdjustment: round(vixAdjustment),
    expirySweetSpot,
    riskRewardScore: round(riskRewardScore),
    eventRiskPenalty,
    riskLevelAdjustment,
    oiStructure,
    trendStrength,
    supportResistance,
    multiTimeframeAlignment,
    historicalPerformance: historicalPerformanceScore,
    greeksAlignment,
    predictionAlignment,
  };

  const rawScore = clamp(Object.values(scoreBreakdown).reduce((sum, value) => sum + (value ?? 0), 0), 0, 100);
  // Data quality can only pull confidence down, never up (Part 5/88): a
  // strong model read on degraded inputs is still a degraded read.
  const dataQuality = clamp(input.dataQualityScore ?? 1, 0, 1);
  const score = round(rawScore * dataQuality);
  if (input.dataQualityScore !== undefined) {
    scoreBreakdown.dataQualityAdjustment = round(score - rawScore);
  }

  const pct = (value: number, max: number) => round(clamp((value / max) * 100, 0, 100));
  const confidence: ConfidenceBreakdownDto = {
    data: round(dataQuality * 100),
    // The prediction engine's own direction confidence when available - it
    // already combines the evidence groups without double counting.
    direction: input.prediction ? input.prediction.directionConfidence : pct(regimeClarity + trendStrength + multiTimeframeAlignment + oiStructure, 20 + 10 + 8 + 10),
    strategy: pct(ivPositioning + expirySweetSpot + riskRewardScore + greeksAlignment + historicalPerformanceScore + eventRiskPenalty, 15 + 10 + 15 + 10),
    execution: pct(liquidity, 20),
  };

  return { score, scoreBreakdown, confidence };
}

