import type { EvidenceDto, EvidenceGroup, PredictedDirection, PredictedRangeDto, PredictionDto } from "../models/prediction.model.js";

/**
 * Direction / magnitude / timing prediction (rulebook Parts 13-14, 66-68).
 *
 * Pure and deterministic: every input arrives in `PredictionFeatures`, so
 * the live engine and the backtester (backtest.service.ts) run *exactly*
 * the same logic, and a backtest can't accidentally see data the live
 * engine wouldn't have.
 *
 * Independent evidence groups each contribute once. Inputs that carry the
 * same information (intraday change, hourly change) are averaged inside
 * one group rather than counted as separate confirmations - that's the
 * double-counting guard.
 */
export interface PredictionFeatures {
  spot: number;
  /** ~45-day close-to-close change, %. */
  mediumTermChangePercent: number | null;
  /** ~5-day hourly change, %. */
  shortTermChangePercent: number | null;
  /** Today vs open, %. */
  intradayChangePercent: number | null;
  gapPercent: number | null;
  dayHigh: number | null;
  dayLow: number | null;
  nearestSupport: number | null;
  nearestResistance: number | null;
  vwapDeviationPercent: number | null;
  oiFlowRatio: number | null;
  /** The OI state engine's directional read (-1..1) with its evidence - an INTERPRETATION, gated by oiWeight. */
  oiRead?: { score: number; detail: string } | null;
  /** 0 until OI has a validated KEEP verdict: the OI group is then shown but carries no weight. */
  oiWeight?: number;
  /** TradingView-default indicators on daily bars (indicatorRead.ts), -1..1 - gated by indicatorWeight like OI. */
  indicatorRead?: { score: number; detail: string } | null;
  /** 0 until TA_INDICATORS has a validated, applied KEEP verdict: the INDICATORS group is shown but carries no weight. */
  indicatorWeight?: number;
  bookImbalance: number | null;
  /** The index's own intraday change, % - null for the index itself. */
  marketChangePercent: number | null;
  relativeVolume: number | null;
  relativeRange: number | null;
  impliedVol: number | null;
  realizedVol: number | null;
  atrPercent: number | null;
  daysToExpiry: number | null;
  /** Minutes left in the session; null outside it. */
  minutesToClose: number | null;
  /** 0-1 from the data-quality model. */
  dataQuality: number;
  now: Date;
}

export interface PredictionParams {
  /** |combined| below this is NEUTRAL. */
  neutralBand: number;
  /** Agreement below this makes a directional read UNCERTAIN. */
  minAgreement: number;
  /** Minimum share of evidence weight that must be present to call a direction at all. */
  minCoverage: number;
  /** Below this data quality (0-1) no direction is called - the same floor (MIN_DATA_QUALITY) below which nothing is tradable. */
  minDataQuality: number;
  /** % intraday move that saturates the momentum signal. */
  momentumScale: number;
  /** % medium-term move that saturates the trend signal. */
  trendScale: number;
  /**
   * Research only (never set live): fade the combined evidence instead of
   * following it - the mean-reversion hypothesis the walk-forward tests.
   */
  contrarian?: boolean;
}

export const DEFAULT_PREDICTION_PARAMS: PredictionParams = {
  neutralBand: 0.15,
  minAgreement: 0.55,
  minCoverage: 0.35,
  minDataQuality: 0.6,
  momentumScale: 0.6,
  trendScale: 4,
};

const WEIGHTS: Record<Exclude<EvidenceGroup, "OI" | "SECTOR" | "INDICATORS">, number> = { TREND: 0.2, MOMENTUM: 0.25, STRUCTURE: 0.15, FLOW: 0.25, MARKET: 0.15 };
/** At a validated weight of 1 the OI group counts as much as FLOW. */
const OI_FULL_WEIGHT = 0.25;
/** At a validated weight of 1 the INDICATORS group counts as much as MOMENTUM. */
export const INDICATOR_FULL_WEIGHT = 0.25;
const SESSION_MINUTES = 375;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const present = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value);

function group(groupName: EvidenceGroup, parts: Array<[number | null, string]>, weight = WEIGHTS[groupName as keyof typeof WEIGHTS]): EvidenceDto | null {
  const available = parts.filter((part): part is [number, string] => present(part[0]));
  if (available.length === 0) return null;
  return {
    group: groupName,
    score: round(clamp(mean(available.map(([score]) => score)), -1, 1), 3),
    weight,
    detail: available.map(([, text]) => text).join("; "),
  };
}

export function buildEvidence(f: PredictionFeatures, params: PredictionParams = DEFAULT_PREDICTION_PARAMS): EvidenceDto[] {
  const evidence: Array<EvidenceDto | null> = [];

  evidence.push(
    group("TREND", [[present(f.mediumTermChangePercent) ? Math.tanh(f.mediumTermChangePercent / params.trendScale) : null, `multi-week change ${f.mediumTermChangePercent}%`]])
  );

  evidence.push(
    group("MOMENTUM", [
      [present(f.intradayChangePercent) ? Math.tanh(f.intradayChangePercent / params.momentumScale) : null, `today ${f.intradayChangePercent}%`],
      [present(f.shortTermChangePercent) ? Math.tanh(f.shortTermChangePercent / (params.momentumScale * 2.5)) : null, `5-day ${f.shortTermChangePercent}%`],
    ])
  );

  // Where price sits in today's range and against known levels, plus a
  // gap that is holding (a gap being faded says nothing about direction).
  const structure: Array<[number | null, string]> = [];
  if (present(f.dayHigh) && present(f.dayLow) && f.dayHigh > f.dayLow) {
    const position = (f.spot - f.dayLow) / (f.dayHigh - f.dayLow);
    structure.push([(position * 2 - 1) * 0.7, `at ${Math.round(position * 100)}% of today's range`]);
  }
  if (present(f.gapPercent) && Math.abs(f.gapPercent) >= 0.3) {
    const holding = !present(f.intradayChangePercent) || Math.sign(f.intradayChangePercent) !== -Math.sign(f.gapPercent) || Math.abs(f.intradayChangePercent) < Math.abs(f.gapPercent) / 2;
    structure.push([holding ? Math.tanh(f.gapPercent) * 0.6 : -Math.tanh(f.gapPercent) * 0.3, `${f.gapPercent}% gap ${holding ? "holding" : "fading"}`]);
  }
  // Only a level still ahead of price is being tested. Price already through it (levels can lag a fast
  // move) is a break - not resistance holding it down or support holding it up - so it adds nothing here.
  if (present(f.nearestResistance) && f.nearestResistance >= f.spot && (f.nearestResistance - f.spot) / f.spot < 0.005) structure.push([-0.3, `pressing resistance ${f.nearestResistance}`]);
  if (present(f.nearestSupport) && f.nearestSupport <= f.spot && (f.spot - f.nearestSupport) / f.spot < 0.005) structure.push([0.3, `sitting on support ${f.nearestSupport}`]);
  evidence.push(group("STRUCTURE", structure));

  // OI is its own group, gated: until validated its weight is 0 - shown so
  // the user can see what OI is doing, but it moves nothing (audit OI-4).
  const oiSignal: [number | null, string] = f.oiRead
    ? [f.oiRead.score, f.oiRead.detail]
    : [f.oiFlowRatio ?? null, `near-money OI flow ${f.oiFlowRatio} (unvalidated interpretation)`];
  evidence.push(group("OI", [oiSignal], round(OI_FULL_WEIGHT * clamp(f.oiWeight ?? 0, 0, 1), 3)));

  // Gated like OI: shown so the user sees what the chart indicators say, weight 0 until validated (TA_INDICATORS).
  if (f.indicatorRead) {
    evidence.push(group("INDICATORS", [[f.indicatorRead.score, f.indicatorRead.detail]], round(INDICATOR_FULL_WEIGHT * clamp(f.indicatorWeight ?? 0, 0, 1), 3)));
  }

  evidence.push(
    group("FLOW", [
      [present(f.vwapDeviationPercent) ? Math.tanh(f.vwapDeviationPercent / 0.4) : null, `${f.vwapDeviationPercent}% vs VWAP`],
      [present(f.bookImbalance) ? f.bookImbalance * 0.5 : null, `order book imbalance ${f.bookImbalance}`],
    ])
  );

  evidence.push(group("MARKET", [[present(f.marketChangePercent) ? Math.tanh(f.marketChangePercent / params.momentumScale) : null, `index ${f.marketChangePercent}%`]]));

  return evidence.filter((item): item is EvidenceDto => item !== null);
}

function rangeFrom(spot: number, sigmaAnnual: number, days: number, tilt: number, horizon: PredictedRangeDto["horizon"], source: PredictedRangeDto["source"]): PredictedRangeDto {
  const halfWidth = spot * sigmaAnnual * Math.sqrt(Math.max(days, 1 / 365) / 365);
  // The directional tilt moves the centre at most a quarter of a sigma -
  // direction evidence shifts the expected range, it doesn't replace it.
  const center = spot + clamp(tilt, -1, 1) * 0.25 * halfWidth;
  return {
    horizon,
    horizonDays: round(days, 3),
    center: round(center),
    lowerBound: round(center - halfWidth),
    upperBound: round(center + halfWidth),
    percent: round((halfWidth / spot) * 100),
    source,
  };
}

export function predict(f: PredictionFeatures, params: PredictionParams = DEFAULT_PREDICTION_PARAMS): PredictionDto {
  const evidence = buildEvidence(f, params);
  const totalWeight =
    Object.values(WEIGHTS).reduce((sum, weight) => sum + weight, 0) +
    OI_FULL_WEIGHT * clamp(f.oiWeight ?? 0, 0, 1) +
    INDICATOR_FULL_WEIGHT * clamp(f.indicatorWeight ?? 0, 0, 1);
  const availableWeight = evidence.reduce((sum, item) => sum + item.weight, 0);
  const coverage = availableWeight / totalWeight;
  const followed = availableWeight > 0 ? evidence.reduce((sum, item) => sum + item.weight * item.score, 0) / availableWeight : 0;
  const combined = params.contrarian ? -followed : followed;
  const dispersion = availableWeight > 0 ? evidence.reduce((sum, item) => sum + item.weight * Math.abs(item.score - followed), 0) / availableWeight : 1;
  const agreement = clamp(1 - dispersion / 1.2, 0, 1);
  const weighted = evidence.filter((item) => item.weight > 0);
  const conflict = weighted.some((item) => item.score >= 0.35) && weighted.some((item) => item.score <= -0.35);

  const quality = present(f.dataQuality) ? clamp(f.dataQuality, 0, 1) : 0;
  const usable = quality >= params.minDataQuality;
  let direction: PredictedDirection;
  if (coverage < params.minCoverage || !usable) direction = "UNCERTAIN";
  else if (Math.abs(combined) < params.neutralBand) direction = conflict ? "UNCERTAIN" : "NEUTRAL";
  else if (agreement < params.minAgreement) direction = "UNCERTAIN";
  else direction = combined > 0 ? "UP" : "DOWN";

  // Participation vs the same time of day confirms (or undermines) a move.
  const participation = f.relativeVolume ?? f.relativeRange;
  const volumeConfirmation = present(participation) ? clamp(0.75 + 0.25 * participation, 0.75, 1.1) : 0.9;

  const directionConfidence =
    direction === "UP" || direction === "DOWN"
      ? clamp(Math.abs(combined) * agreement * coverage * volumeConfirmation * quality * 160, 0, 100)
      : direction === "NEUTRAL"
        ? clamp((1 - Math.abs(combined) / params.neutralBand) * agreement * coverage * quality * 80, 0, 100)
        : 0;

  // Poor data pulls the probability toward a coin flip, as it does the confidence (Part 88); unusable data is one.
  const probabilityUp = usable ? clamp(0.5 + 0.35 * combined * agreement * coverage * quality, 0.15, 0.85) : 0.5;

  // Magnitude: option-implied vol is the market's own estimate; realized vol
  // checks it. They disagreeing is itself low magnitude confidence.
  const ivUsable = present(f.impliedVol) && f.impliedVol > 0;
  const sigma = ivUsable ? f.impliedVol : present(f.realizedVol) && f.realizedVol > 0 ? f.realizedVol : null;
  const magnitudeConfidence =
    present(f.impliedVol) && present(f.realizedVol) && f.impliedVol > 0 && f.realizedVol > 0
      ? clamp((1 - Math.abs(f.impliedVol - f.realizedVol) / Math.max(f.impliedVol, f.realizedVol)) * 100 * quality, 0, 100)
      : present(sigma)
        ? 50 * quality
        : 0;
  const tilt = direction === "UP" || direction === "DOWN" ? combined * agreement : 0;
  const expectedRange =
    present(sigma) && sigma > 0 && present(f.daysToExpiry) && f.daysToExpiry > 0
      ? rangeFrom(f.spot, sigma, f.daysToExpiry, tilt, "EXPIRY", ivUsable ? "IV" : "RV")
      : null;

  const atrUsable = present(f.atrPercent) && f.atrPercent > 0;
  const dailySigma = atrUsable ? (f.atrPercent! / 100) * Math.sqrt(252) * 0.8 : sigma;
  const intradayRange =
    present(dailySigma) && dailySigma > 0 && present(f.minutesToClose) && f.minutesToClose > 0
      ? rangeFrom(f.spot, dailySigma, (f.minutesToClose / SESSION_MINUTES) * (365 / 252), tilt, "SESSION_CLOSE", atrUsable ? "ATR" : ivUsable ? "IV" : "RV")
      : null;

  // Timing: opening minutes are noise, the last minutes have no time left,
  // and expiry day compresses everything.
  let timingConfidence = 100;
  if (present(f.minutesToClose)) {
    if (f.minutesToClose > SESSION_MINUTES - 15) timingConfidence -= 50;
    else if (f.minutesToClose < 30) timingConfidence -= 40;
  }
  if (present(f.daysToExpiry) && f.daysToExpiry < 1) timingConfidence -= 30;
  timingConfidence = clamp(timingConfidence * quality, 0, 100);

  const halfWidth = expectedRange ? (expectedRange.upperBound - expectedRange.lowerBound) / 2 : f.spot * 0.01;
  // A level price has already gone through can't invalidate the call - it would read as broken at once.
  const support = present(f.nearestSupport) && f.nearestSupport < f.spot ? f.nearestSupport : null;
  const resistance = present(f.nearestResistance) && f.nearestResistance > f.spot ? f.nearestResistance : null;
  const invalidationLevels =
    direction === "UP"
      ? { below: round(support ?? f.spot - 0.5 * halfWidth), above: null }
      : direction === "DOWN"
        ? { below: null, above: round(resistance ?? f.spot + 0.5 * halfWidth) }
        : direction === "NEUTRAL"
          ? { below: round(f.spot - halfWidth), above: round(f.spot + halfWidth) }
          : { below: null, above: null };

  const validityMinutes = present(f.minutesToClose) ? Math.max(1, Math.min(5, f.minutesToClose)) : 5;
  const strongest = [...evidence].sort((a, b) => Math.abs(b.weight * b.score) - Math.abs(a.weight * a.score))[0];
  const summary =
    direction === "UNCERTAIN"
      ? !usable
        ? "Data quality is too poor to call a direction."
        : coverage < params.minCoverage
          ? "Not enough independent evidence to call a direction."
          : "Independent evidence conflicts - no reliable direction."
      : `${direction === "NEUTRAL" ? "Range-bound" : direction === "UP" ? "Upward" : "Downward"} bias (${Math.round(directionConfidence)}% direction confidence, ${Math.round(agreement * 100)}% agreement)` +
        (expectedRange ? `, expected ${expectedRange.lowerBound}-${expectedRange.upperBound} by expiry` : "") +
        (strongest ? `; strongest evidence: ${strongest.group.toLowerCase()} (${strongest.detail})` : "") +
        ".";

  return {
    direction,
    probabilityUp: round(probabilityUp, 3),
    directionConfidence: Math.round(directionConfidence),
    magnitudeConfidence: Math.round(magnitudeConfidence),
    timingConfidence: Math.round(timingConfidence),
    agreement: round(agreement, 3),
    coverage: round(coverage, 3),
    evidence,
    expectedRange,
    intradayRange,
    invalidationLevels,
    summary,
    generatedAt: f.now.toISOString(),
    validUntil: new Date(f.now.getTime() + validityMinutes * 60_000).toISOString(),
  };
}
