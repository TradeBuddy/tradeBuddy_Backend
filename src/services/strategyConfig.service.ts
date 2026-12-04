import type { Prisma, StrategyConfig } from "@prisma/client";
import { logger } from "../utils/logger.js";
import {
  DEFAULT_SCORING_WEIGHTS,
  type ScoringWeightsConfig,
  type StrategyConfigDto,
  type UpdateStrategyConfigInput,
} from "../models/adminConfig.model.js";
import * as strategyConfigRepository from "../repositories/strategyConfig.repository.js";
import { BadRequestError } from "../utils/errors.js";
import { resolveTimeframeProfile, type TimeframeProfileOverrides } from "./traderProfile.js";

export const DEFAULT_CONFIG: StrategyConfigDto = {
  id: "default-config",
  key: "DEFAULT",
  name: "Default Strategy Configuration",
  // Kept in sync with strategyConfig.repository.ts's upsertDefaultConfig -
  // SHORT_STRADDLE/SHORT_STRANGLE/IRON_BUTTERFLY are intentionally left out
  // (PRD §8 footnote: unlimited-risk structures are opt-in via admin config).
  enabledStrategies: [
    "LONG_CALL",
    "LONG_PUT",
    "BULL_CALL_SPREAD",
    "BEAR_PUT_SPREAD",
    "BULL_PUT_SPREAD",
    "BEAR_CALL_SPREAD",
    "LONG_STRADDLE",
    "LONG_STRANGLE",
    "IRON_CONDOR",
    "BUTTERFLY",
    "PUT_BUTTERFLY",
    "DIAGONAL_SPREAD",
    "CALL_BACKSPREAD",
    "PUT_BACKSPREAD",
    "COVERED_CALL",
    "PROTECTIVE_PUT",
    "COLLAR",
  ],
  minConfidenceReady: 80.0,
  minConfidenceWatch: 65.0,
  minVolume: 100,
  maxBidAskSpreadPercent: 10.0,
  minLiquidityScore: 5.0,
  wingOffset: 3,
  strangleOffset: 2,
  innerWing: 2,
  outerWing: 5,
  butterflyWing: 3,
  vixLowThreshold: 12.0,
  vixHighThreshold: 20.0,
  expirySweetSpotMinDays: 7,
  expirySweetSpotMaxDays: 35,
  minRiskRewardRatio: null,
  scoringWeights: { ...DEFAULT_SCORING_WEIGHTS },
  timeframeProfiles: null,
  isDefault: true,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

let cachedConfig: StrategyConfigDto | null = null;
let lastFetchTime = 0;
const CACHE_TTL_MS = 30_000; // 30 seconds

export function mapPrismaToDto(raw: StrategyConfig): StrategyConfigDto {
  return {
    id: raw.id,
    key: raw.key,
    name: raw.name,
    enabledStrategies: raw.enabledStrategies,
    minConfidenceReady: raw.minConfidenceReady,
    minConfidenceWatch: raw.minConfidenceWatch,
    minVolume: raw.minVolume,
    maxBidAskSpreadPercent: raw.maxBidAskSpreadPercent,
    minLiquidityScore: raw.minLiquidityScore,
    wingOffset: raw.wingOffset,
    strangleOffset: raw.strangleOffset,
    innerWing: raw.innerWing,
    outerWing: raw.outerWing,
    butterflyWing: raw.butterflyWing,
    vixLowThreshold: raw.vixLowThreshold,
    vixHighThreshold: raw.vixHighThreshold,
    expirySweetSpotMinDays: raw.expirySweetSpotMinDays,
    expirySweetSpotMaxDays: raw.expirySweetSpotMaxDays,
    minRiskRewardRatio: raw.minRiskRewardRatio ?? null,
    scoringWeights: {
      ...DEFAULT_SCORING_WEIGHTS,
      ...((raw.scoringWeights as unknown as ScoringWeightsConfig | null) ?? {}),
    },
    timeframeProfiles: (raw.timeframeProfiles as unknown as TimeframeProfileOverrides | null | undefined) ?? null,
    isDefault: raw.isDefault,
    createdAt: raw.createdAt instanceof Date ? raw.createdAt.toISOString() : String(raw.createdAt),
    updatedAt: raw.updatedAt instanceof Date ? raw.updatedAt.toISOString() : String(raw.updatedAt),
  };
}

export async function getActiveConfig(): Promise<StrategyConfigDto> {
  const now = Date.now();
  if (cachedConfig && now - lastFetchTime < CACHE_TTL_MS) {
    return cachedConfig;
  }

  try {
    let raw = await strategyConfigRepository.getDefaultConfig();
    if (!raw) {
      raw = await strategyConfigRepository.upsertDefaultConfig({});
    }

    cachedConfig = mapPrismaToDto(raw);
    lastFetchTime = now;
    return cachedConfig;
  } catch (error) {
    // Last known-good admin config is fine to keep using through a DB blip.
    // With no cached copy, fail closed: falling back to the built-in defaults
    // could silently re-enable strategies an admin had disabled.
    if (cachedConfig) {
      logger.warn({ error }, "Strategy config refresh failed - keeping last known-good config");
      return cachedConfig;
    }
    logger.error({ error }, "Strategy config unavailable and nothing cached - refusing to evaluate strategies");
    throw error;
  }
}

export async function updateConfig(input: UpdateStrategyConfigInput): Promise<StrategyConfigDto> {
  // scoringWeights is a patch just like the top-level payload. Merge it with
  // the active values so updating one admin input never clears the others.
  const currentConfig = input.scoringWeights ? await getActiveConfig() : null;
  const scoringWeights = input.scoringWeights
    ? {
        ...DEFAULT_SCORING_WEIGHTS,
        ...(currentConfig?.scoringWeights ?? {}),
        ...input.scoringWeights,
      }
    : undefined;

  // Same patch semantics per trader type: overriding one field of one type keeps every other override.
  let timeframeProfiles: TimeframeProfileOverrides | null | undefined;
  if (input.timeframeProfiles === null) timeframeProfiles = null;
  else if (input.timeframeProfiles) {
    const current = (currentConfig ?? (await getActiveConfig())).timeframeProfiles ?? {};
    const merged: TimeframeProfileOverrides = { ...current };
    for (const [type, patch] of Object.entries(input.timeframeProfiles) as Array<[keyof TimeframeProfileOverrides, NonNullable<TimeframeProfileOverrides[keyof TimeframeProfileOverrides]>]>) {
      const before = current[type];
      merged[type] = { ...before, ...patch, ...(patch.weights || before?.weights ? { weights: { ...before?.weights, ...patch.weights } as never } : {}) };
      const { problem } = resolveTimeframeProfile(type, merged);
      if (problem) throw new BadRequestError(`${type} timeframe profile: ${problem}`);
    }
    timeframeProfiles = merged;
  }

  const raw = await strategyConfigRepository.upsertDefaultConfig({
    name: input.name,
    enabledStrategies: input.enabledStrategies,
    minConfidenceReady: input.minConfidenceReady,
    minConfidenceWatch: input.minConfidenceWatch,
    minVolume: input.minVolume,
    maxBidAskSpreadPercent: input.maxBidAskSpreadPercent,
    minLiquidityScore: input.minLiquidityScore,
    wingOffset: input.wingOffset,
    strangleOffset: input.strangleOffset,
    innerWing: input.innerWing,
    outerWing: input.outerWing,
    butterflyWing: input.butterflyWing,
    vixLowThreshold: input.vixLowThreshold,
    vixHighThreshold: input.vixHighThreshold,
    expirySweetSpotMinDays: input.expirySweetSpotMinDays,
    expirySweetSpotMaxDays: input.expirySweetSpotMaxDays,
    minRiskRewardRatio: input.minRiskRewardRatio,
    scoringWeights: scoringWeights as unknown as Prisma.JsonValue,
    timeframeProfiles: timeframeProfiles as unknown as Prisma.JsonValue | undefined,
  });

  cachedConfig = mapPrismaToDto(raw);
  lastFetchTime = Date.now();
  return cachedConfig;
}

export async function resetConfigToDefaults(): Promise<StrategyConfigDto> {
  const raw = await strategyConfigRepository.upsertDefaultConfig({
    name: "Default Strategy Configuration",
    enabledStrategies: DEFAULT_CONFIG.enabledStrategies,
    minConfidenceReady: DEFAULT_CONFIG.minConfidenceReady,
    minConfidenceWatch: DEFAULT_CONFIG.minConfidenceWatch,
    minVolume: DEFAULT_CONFIG.minVolume,
    maxBidAskSpreadPercent: DEFAULT_CONFIG.maxBidAskSpreadPercent,
    minLiquidityScore: DEFAULT_CONFIG.minLiquidityScore,
    wingOffset: DEFAULT_CONFIG.wingOffset,
    strangleOffset: DEFAULT_CONFIG.strangleOffset,
    innerWing: DEFAULT_CONFIG.innerWing,
    outerWing: DEFAULT_CONFIG.outerWing,
    butterflyWing: DEFAULT_CONFIG.butterflyWing,
    vixLowThreshold: DEFAULT_CONFIG.vixLowThreshold,
    vixHighThreshold: DEFAULT_CONFIG.vixHighThreshold,
    expirySweetSpotMinDays: DEFAULT_CONFIG.expirySweetSpotMinDays,
    expirySweetSpotMaxDays: DEFAULT_CONFIG.expirySweetSpotMaxDays,
    minRiskRewardRatio: null,
    scoringWeights: { ...DEFAULT_SCORING_WEIGHTS } as unknown as Prisma.JsonValue,
    timeframeProfiles: null,
  });

  cachedConfig = mapPrismaToDto(raw);
  lastFetchTime = Date.now();
  return cachedConfig;
}

export function clearCache(): void {
  cachedConfig = null;
  lastFetchTime = 0;
}
