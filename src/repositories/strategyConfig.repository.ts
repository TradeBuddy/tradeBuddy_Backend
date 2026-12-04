import { Prisma, type StrategyConfig } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";
import { DEFAULT_SCORING_WEIGHTS } from "../models/adminConfig.model.js";

const DEFAULT_CONFIG_KEY = "DEFAULT";

export async function getDefaultConfig(): Promise<StrategyConfig | null> {
  try {
    return await prisma.strategyConfig.findUnique({
      where: { key: DEFAULT_CONFIG_KEY },
    });
  } catch (error) {
    logger.error({ error }, "Failed to get strategy config");
    throw new DatabaseError("Failed to fetch strategy configuration");
  }
}

/** Undefined = leave as is; null = clear every override (a JSON column needs DbNull for that). */
const timeframeProfilesInput = (value: Prisma.JsonValue | undefined) =>
  value === undefined ? undefined : value === null ? Prisma.DbNull : (value as Prisma.InputJsonValue);

export async function upsertDefaultConfig(data: Partial<StrategyConfig>): Promise<StrategyConfig> {
  try {
    // Identity/timestamp columns are owned by the database - never taken from the caller.
    const rest: Partial<StrategyConfig> = { ...data };
    delete rest.key;
    delete rest.id;
    delete rest.createdAt;
    delete rest.updatedAt;
    return await prisma.strategyConfig.upsert({
      where: { key: DEFAULT_CONFIG_KEY },
      create: {
        key: DEFAULT_CONFIG_KEY,
        name: rest.name ?? "Default Strategy Configuration",
        // SHORT_STRADDLE/SHORT_STRANGLE/IRON_BUTTERFLY are deliberately
        // excluded from the default - PRD §8 footnote flags unlimited-risk
        // structures as needing to be opt-in; an admin enables them here.
        // BULL_PUT_SPREAD/BEAR_CALL_SPREAD are defined-risk credit spreads
        // (same risk tier as BULL_CALL_SPREAD/BEAR_PUT_SPREAD) and are the
        // primary pick for a bullish/bearish HIGH_VOLATILITY regime
        // (marketState.service.ts candidatesForState) - excluding them by
        // default would silently zero out that entire regime branch.
        enabledStrategies: rest.enabledStrategies ?? [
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
        minConfidenceReady: rest.minConfidenceReady ?? 80.0,
        minConfidenceWatch: rest.minConfidenceWatch ?? 65.0,
        minVolume: rest.minVolume ?? 100,
        maxBidAskSpreadPercent: rest.maxBidAskSpreadPercent ?? 10.0,
        minLiquidityScore: rest.minLiquidityScore ?? 5.0,
        wingOffset: rest.wingOffset ?? 3,
        strangleOffset: rest.strangleOffset ?? 2,
        innerWing: rest.innerWing ?? 2,
        outerWing: rest.outerWing ?? 5,
        butterflyWing: rest.butterflyWing ?? 3,
        vixLowThreshold: rest.vixLowThreshold ?? 12.0,
        vixHighThreshold: rest.vixHighThreshold ?? 20.0,
        expirySweetSpotMinDays: rest.expirySweetSpotMinDays ?? 7,
        expirySweetSpotMaxDays: rest.expirySweetSpotMaxDays ?? 35,
        minRiskRewardRatio: rest.minRiskRewardRatio ?? null,
        scoringWeights: rest.scoringWeights !== undefined ? (rest.scoringWeights as Prisma.InputJsonValue) : DEFAULT_SCORING_WEIGHTS,
        timeframeProfiles: timeframeProfilesInput(rest.timeframeProfiles),
        isDefault: true,
      },
      update: {
        name: rest.name,
        enabledStrategies: rest.enabledStrategies,
        minConfidenceReady: rest.minConfidenceReady,
        minConfidenceWatch: rest.minConfidenceWatch,
        minVolume: rest.minVolume,
        maxBidAskSpreadPercent: rest.maxBidAskSpreadPercent,
        minLiquidityScore: rest.minLiquidityScore,
        wingOffset: rest.wingOffset,
        strangleOffset: rest.strangleOffset,
        innerWing: rest.innerWing,
        outerWing: rest.outerWing,
        butterflyWing: rest.butterflyWing,
        vixLowThreshold: rest.vixLowThreshold,
        vixHighThreshold: rest.vixHighThreshold,
        expirySweetSpotMinDays: rest.expirySweetSpotMinDays,
        expirySweetSpotMaxDays: rest.expirySweetSpotMaxDays,
        minRiskRewardRatio: rest.minRiskRewardRatio,
        scoringWeights: rest.scoringWeights !== undefined ? (rest.scoringWeights as Prisma.InputJsonValue) : undefined,
        timeframeProfiles: timeframeProfilesInput(rest.timeframeProfiles),
        updatedAt: new Date(),
      },
    });
  } catch (error) {
    logger.error({ error, data }, "Failed to upsert strategy config");
    throw new DatabaseError("Failed to update strategy configuration");
  }
}
