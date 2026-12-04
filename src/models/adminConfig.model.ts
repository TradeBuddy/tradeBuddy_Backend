import { z } from "zod";
import { strategyTypes, traderTypes } from "./auth.model.js";
import type { TimeframeProfileOverrides } from "../services/traderProfile.js";

export const runBacktestSchema = z.object({
  symbol: z.string().min(1).max(30),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  horizonDays: z.number().int().min(1).max(30).optional(),
  trainBars: z.number().int().min(40).max(1000).optional(),
  testBars: z.number().int().min(5).max(250).optional(),
  includeTrades: z.boolean().optional(),
});
export type RunBacktestInput = z.infer<typeof runBacktestSchema>;

/** Radar spec §§19-20 - walk-forward across many symbols with per-strategy verdicts. Omitted symbols = every tracked underlying. */
export const validateStrategiesSchema = z.object({
  symbols: z.array(z.string().min(1).max(30)).max(100).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  horizonDays: z.number().int().min(1).max(30).optional(),
  trainBars: z.number().int().min(40).max(1000).optional(),
  testBars: z.number().int().min(5).max(250).optional(),
});
export type ValidateStrategiesInput = z.infer<typeof validateStrategiesSchema>;

export const runOiValidationSchema = z.object({
  symbol: z.string().min(1).max(30),
  days: z.number().int().min(5).max(120).optional(),
  horizonMinutes: z.union([z.literal(5), z.literal(15), z.literal(30), z.literal(60)]).optional(),
  /** Store the verdicts (they still have to be applied explicitly). */
  persist: z.boolean().optional(),
});
export type RunOiValidationInput = z.infer<typeof runOiValidationSchema>;

export const runIndicatorValidationSchema = z.object({
  /** Default: every tradable symbol with stored daily candles. */
  symbols: z.array(z.string().min(1).max(30)).max(500).optional(),
  horizonDays: z.number().int().min(1).max(20).optional(),
  /** Store the verdict (it still has to be applied explicitly). */
  persist: z.boolean().optional(),
});
export type RunIndicatorValidationInput = z.infer<typeof runIndicatorValidationSchema>;

export const applyFeatureWeightSchema = z.object({
  feature: z.enum(["OI_STATE", "OI_FLOW", "PCR", "OI_MIGRATION", "TA_INDICATORS"]),
  weight: z.number().min(0).max(1),
});
export type ApplyFeatureWeightInput = z.infer<typeof applyFeatureWeightSchema>;

export const setSafeModeSchema = z.object({
  /** null = clear the manual override and return to automatic. */
  level: z.enum(["NORMAL", "CAUTION", "SAFE"]).nullable(),
  minutes: z.number().int().min(1).max(24 * 60).optional(),
});
export type SetSafeModeInput = z.infer<typeof setSafeModeSchema>;

export interface ScoringWeightsConfig {
  regimeClarityTrendingBreakout?: number;
  regimeClarityRangeHighLowVol?: number;
  regimeClarityUncertain?: number;
  liquidityMaxSpreadPoints?: number;
  liquiditySpreadMultiplier?: number;
  liquidityActivityVolumeWeight?: number;
  liquidityActivityOiWeight?: number;
  ivPositioningHighIvMultiplier?: number;
  ivPositioningLowIvMultiplier?: number;
  vixAdjustmentBase?: number;
  vixAdjustmentSlope?: number;
  expirySweetSpotPoints?: number;
  expiryMediumPoints?: number;
  expiryLowPoints?: number;
  riskRewardMultiplier?: number;
  eventPenaltyLow?: number;
  eventPenaltyMedium?: number;
  eventPenaltyHigh?: number;
  riskLevelAlignmentMatch?: number;
  riskLevelAlignmentClose?: number;
  riskLevelAlignmentFar?: number;
  oiStructureMaxPoints?: number;
  oiStructureMultiplier?: number;
  oiStructureNeutralPoints?: number;
  trendStrengthMaxPoints?: number;
  trendStrengthMultiplier?: number;
  trendStrengthNeutralPoints?: number;
  supportResistanceMaxPoints?: number;
  supportResistanceMultiplier?: number;
  supportResistanceNeutralPoints?: number;
  multiTimeframeAlignmentPoints?: number;
  multiTimeframeAlignmentNeutralPoints?: number;
  historicalPerformanceMaxPoints?: number;
  historicalPerformanceMinSampleSize?: number;
  historicalPerformanceMultiplier?: number;
  greeksAlignmentMaxPoints?: number;
  greeksDeltaWeight?: number;
  greeksDeltaScale?: number;
  greeksNeutralDeltaBand?: number;
  greeksThetaCreditScale?: number;
  greeksThetaDebitScale?: number;
}

/**
 * The effective scoring-engine defaults. Keeping these in one exported object
 * lets the engine, persistence layer, and admin UI use the same values instead
 * of relying on an undocumented collection of nullish-coalescing fallbacks.
 */
export const DEFAULT_SCORING_WEIGHTS = {
  regimeClarityTrendingBreakout: 20,
  regimeClarityRangeHighLowVol: 14,
  regimeClarityUncertain: 0,
  liquidityMaxSpreadPoints: 10,
  liquiditySpreadMultiplier: 100,
  liquidityActivityVolumeWeight: 1.5,
  liquidityActivityOiWeight: 1,
  ivPositioningHighIvMultiplier: 60,
  ivPositioningLowIvMultiplier: 35,
  vixAdjustmentBase: 14,
  vixAdjustmentSlope: 0.5,
  expirySweetSpotPoints: 10,
  expiryMediumPoints: 6,
  expiryLowPoints: 2,
  riskRewardMultiplier: 5,
  eventPenaltyLow: -2,
  eventPenaltyMedium: -7,
  eventPenaltyHigh: -15,
  riskLevelAlignmentMatch: 10,
  riskLevelAlignmentClose: 0,
  riskLevelAlignmentFar: -10,
  oiStructureMaxPoints: 10,
  oiStructureMultiplier: 20,
  oiStructureNeutralPoints: 3,
  trendStrengthMaxPoints: 10,
  trendStrengthMultiplier: 8,
  trendStrengthNeutralPoints: 3,
  supportResistanceMaxPoints: 10,
  supportResistanceMultiplier: 4,
  supportResistanceNeutralPoints: 5,
  multiTimeframeAlignmentPoints: 8,
  multiTimeframeAlignmentNeutralPoints: 3,
  historicalPerformanceMaxPoints: 8,
  historicalPerformanceMinSampleSize: 8,
  historicalPerformanceMultiplier: 0.3,
  greeksAlignmentMaxPoints: 10,
  greeksDeltaWeight: 0.6,
  greeksDeltaScale: 20,
  greeksNeutralDeltaBand: 20,
  greeksThetaCreditScale: 50,
  greeksThetaDebitScale: 200,
} as const satisfies Required<ScoringWeightsConfig>;

export const scoringWeightsSchema = z.object({
  regimeClarityTrendingBreakout: z.number().min(0).max(50).optional(),
  regimeClarityRangeHighLowVol: z.number().min(0).max(50).optional(),
  regimeClarityUncertain: z.number().min(0).max(50).optional(),
  liquidityMaxSpreadPoints: z.number().min(0).max(50).optional(),
  liquiditySpreadMultiplier: z.number().min(0).max(500).optional(),
  liquidityActivityVolumeWeight: z.number().min(0).max(10).optional(),
  liquidityActivityOiWeight: z.number().min(0).max(10).optional(),
  ivPositioningHighIvMultiplier: z.number().min(0).max(200).optional(),
  ivPositioningLowIvMultiplier: z.number().min(0).max(200).optional(),
  vixAdjustmentBase: z.number().min(0).max(50).optional(),
  vixAdjustmentSlope: z.number().min(0).max(10).optional(),
  expirySweetSpotPoints: z.number().min(0).max(30).optional(),
  expiryMediumPoints: z.number().min(0).max(30).optional(),
  expiryLowPoints: z.number().min(0).max(30).optional(),
  riskRewardMultiplier: z.number().min(0).max(20).optional(),
  eventPenaltyLow: z.number().min(-50).max(0).optional(),
  eventPenaltyMedium: z.number().min(-50).max(0).optional(),
  eventPenaltyHigh: z.number().min(-50).max(0).optional(),
  riskLevelAlignmentMatch: z.number().min(-50).max(50).optional(),
  riskLevelAlignmentClose: z.number().min(-50).max(50).optional(),
  riskLevelAlignmentFar: z.number().min(-50).max(50).optional(),
  oiStructureMaxPoints: z.number().min(0).max(30).optional(),
  oiStructureMultiplier: z.number().min(0).max(100).optional(),
  oiStructureNeutralPoints: z.number().min(0).max(30).optional(),
  trendStrengthMaxPoints: z.number().min(0).max(30).optional(),
  trendStrengthMultiplier: z.number().min(0).max(50).optional(),
  trendStrengthNeutralPoints: z.number().min(0).max(30).optional(),
  supportResistanceMaxPoints: z.number().min(0).max(30).optional(),
  supportResistanceMultiplier: z.number().min(0).max(50).optional(),
  supportResistanceNeutralPoints: z.number().min(0).max(30).optional(),
  multiTimeframeAlignmentPoints: z.number().min(0).max(30).optional(),
  multiTimeframeAlignmentNeutralPoints: z.number().min(0).max(30).optional(),
  historicalPerformanceMaxPoints: z.number().min(0).max(30).optional(),
  historicalPerformanceMinSampleSize: z.number().int().min(1).max(1000).optional(),
  historicalPerformanceMultiplier: z.number().min(0).max(5).optional(),
  greeksAlignmentMaxPoints: z.number().min(0).max(30).optional(),
  greeksDeltaWeight: z.number().min(0).max(1).optional(),
  greeksDeltaScale: z.number().min(1).max(200).optional(),
  greeksNeutralDeltaBand: z.number().min(1).max(200).optional(),
  greeksThetaCreditScale: z.number().min(1).max(500).optional(),
  greeksThetaDebitScale: z.number().min(1).max(2000).optional(),
}).optional();

const timeframes = ["1minute", "3minute", "5minute", "15minute", "30minute", "1hour", "4hour", "day", "week", "month"] as const;
const weight = z.number().min(0).max(1);

/** One trader type's timeframe profile override - any field, the rest stay at the defaults (traderProfile.ts). */
const timeframeProfileOverrideSchema = z
  .object({
    primary: z.enum(timeframes),
    confirmation: z.enum(timeframes),
    entry: z.enum(timeframes),
    horizon: z.string().min(1).max(60),
    entryStrategy: z.enum(["supertrend", "maCross", "rsi", "macd"]),
    entryConfirmBars: z.number().int().min(1).max(10),
    weights: z.object({ primary: weight, confirmation: weight, entry: weight }).partial(),
    confirmationConflict: z.enum(["BLOCK", "REDUCE"]),
  })
  .partial()
  .strict();

/** Keyed by trader type; null clears every override. Ordering (entry <= primary <= confirmation) is checked once merged with the defaults. */
export const timeframeProfilesSchema = z.record(z.enum(traderTypes), timeframeProfileOverrideSchema).nullable().optional();

export const updateStrategyConfigSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  enabledStrategies: z.array(z.enum(strategyTypes)).min(1).optional(),
  minConfidenceReady: z.number().min(0).max(100).optional(),
  minConfidenceWatch: z.number().min(0).max(100).optional(),
  minVolume: z.number().int().min(0).optional(),
  maxBidAskSpreadPercent: z.number().min(0).max(100).optional(),
  minLiquidityScore: z.number().min(0).max(20).optional(),
  wingOffset: z.number().int().min(1).max(10).optional(),
  strangleOffset: z.number().int().min(1).max(10).optional(),
  innerWing: z.number().int().min(1).max(10).optional(),
  outerWing: z.number().int().min(1).max(10).optional(),
  butterflyWing: z.number().int().min(1).max(10).optional(),
  vixLowThreshold: z.number().min(0).max(50).optional(),
  vixHighThreshold: z.number().min(0).max(100).optional(),
  expirySweetSpotMinDays: z.number().int().min(1).max(365).optional(),
  expirySweetSpotMaxDays: z.number().int().min(1).max(365).optional(),
  /** PRD §28's "risk/reward thresholds" - a real hard gate, not just the scoringWeights.riskRewardMultiplier nudge. Null/omitted = no gate. */
  minRiskRewardRatio: z.number().min(0).max(50).nullable().optional(),
  scoringWeights: scoringWeightsSchema,
  timeframeProfiles: timeframeProfilesSchema,
});

export type UpdateStrategyConfigInput = z.infer<typeof updateStrategyConfigSchema>;

export interface StrategyConfigDto {
  id: string;
  key: string;
  name: string;
  enabledStrategies: string[];
  minConfidenceReady: number;
  minConfidenceWatch: number;
  minVolume: number;
  maxBidAskSpreadPercent: number;
  minLiquidityScore: number;
  wingOffset: number;
  strangleOffset: number;
  innerWing: number;
  outerWing: number;
  butterflyWing: number;
  vixLowThreshold: number;
  vixHighThreshold: number;
  expirySweetSpotMinDays: number;
  expirySweetSpotMaxDays: number;
  minRiskRewardRatio: number | null;
  scoringWeights: ScoringWeightsConfig | null;
  /** Admin overrides of the trader-type timeframe profiles; null = defaults. */
  timeframeProfiles?: TimeframeProfileOverrides | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}
