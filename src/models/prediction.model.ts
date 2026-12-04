import type { RejectedStrategyDto, StrategyType } from "./strategy.model.js";

export type PredictedDirection = "UP" | "DOWN" | "NEUTRAL" | "UNCERTAIN";

export type EvidenceGroup = "TREND" | "MOMENTUM" | "STRUCTURE" | "FLOW" | "MARKET" | "OI" | "SECTOR" | "INDICATORS";

/** One independent evidence group's read. Correlated inputs (RSI/MACD-style duplicates) are averaged *inside* a group so they count once. */
export interface EvidenceDto {
  group: EvidenceGroup;
  /** -1 (strongly down) .. +1 (strongly up). */
  score: number;
  weight: number;
  detail: string;
}

export interface PredictedRangeDto {
  /** Horizon this range applies to. */
  horizon: "EXPIRY" | "SESSION_CLOSE";
  horizonDays: number;
  center: number;
  lowerBound: number;
  upperBound: number;
  /** 1-sigma half-width as % of spot. */
  percent: number;
  /** IV = option-implied; RV = realized (IV unavailable); ATR = intraday average true range. */
  source: "IV" | "RV" | "ATR";
}

/**
 * A conditional, time-boxed estimate - not a forecast guarantee (Part 99).
 * It's recomputed from scratch every scan; `validUntil` is when it must be
 * treated as expired even if nothing forces an earlier revalidation.
 */
export interface PredictionDto {
  direction: PredictedDirection;
  /** Heuristic probability the underlying ends the horizon higher (0.15-0.85, deliberately never extreme). Calibrated by the model-health monitor. */
  probabilityUp: number;
  /** 0-100 each - kept separate so one number never hides a weak component (Part 66). */
  directionConfidence: number;
  magnitudeConfidence: number;
  timingConfidence: number;
  /** 0-1: how much the independent evidence groups agree. */
  agreement: number;
  /** 0-1: share of the evidence weight that was actually available. */
  coverage: number;
  evidence: EvidenceDto[];
  expectedRange: PredictedRangeDto | null;
  intradayRange: PredictedRangeDto | null;
  /** Spot levels whose break invalidates this read. */
  invalidationLevels: { below: number | null; above: number | null };
  summary: string;
  generatedAt: string;
  validUntil: string;
}

export interface AdviceDto {
  action: "TRADE" | "WATCH" | "NO_TRADE";
  headline: string;
  strategy: StrategyType | null;
  /** Evidence and checks that selected this strategy. */
  whyThis: string[];
  /** Why every other candidate lost or was rejected (Part 92). */
  whyNotOthers: RejectedStrategyDto[];
  keyRisks: string[];
  invalidation: string[];
  validUntil: string | null;
  disclaimer: string;
}
