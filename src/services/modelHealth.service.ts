import { logger } from "../utils/logger.js";
import { onePerTrade } from "../utils/onePerTrade.js";
import * as snapshotRepository from "../repositories/opportunitySnapshot.repository.js";
import type { HealthSnapshotRow } from "../repositories/opportunitySnapshot.repository.js";

/**
 * Model drift and calibration monitor (rulebook Parts 70, 75). Works only on
 * settled outcomes. Small samples are reported as INSUFFICIENT_DATA rather
 * than as evidence either way.
 */
export const MIN_SAMPLE = 20;
const RECENT_WINDOW = 30;
const CACHE_TTL_MS = 10 * 60_000;

export interface StrategyHealthDto {
  strategy: string;
  baselineWinRate: number | null;
  recentWinRate: number | null;
  baselineSample: number;
  recentSample: number;
  /** Two-proportion z-score of recent vs baseline win rate (negative = worse). */
  zScore: number | null;
  drift: boolean;
}

export interface CalibrationBinDto {
  predictedFrom: number;
  predictedTo: number;
  meanPredicted: number;
  actualWinRate: number;
  count: number;
}

export interface ModelHealthDto {
  status: "OK" | "DRIFT" | "INSUFFICIENT_DATA";
  sampleSize: number;
  strategies: StrategyHealthDto[];
  /** Brier score of the probability-of-profit estimate vs WIN (0 = perfect, 0.25 = coin flip). Null below the sample floor. */
  popBrierScore: number | null;
  popCalibration: CalibrationBinDto[];
  /** Hit rate of the UP/DOWN direction calls against where the underlying actually settled. */
  directionHitRate: number | null;
  directionSample: number;
  /** Brier score of probabilityUp vs "settled higher". */
  directionBrierScore: number | null;
  warnings: string[];
  computedAt: string;
}

const round = (value: number, digits = 3) => Math.round(value * 10 ** digits) / 10 ** digits;

function winRate(rows: HealthSnapshotRow[]): number | null {
  const decisive = rows.filter((row) => row.outcomeStatus === "WIN" || row.outcomeStatus === "LOSS");
  if (decisive.length === 0) return null;
  return decisive.filter((row) => row.outcomeStatus === "WIN").length / decisive.length;
}

function twoProportionZ(p1: number, n1: number, p2: number, n2: number): number | null {
  const pooled = (p1 * n1 + p2 * n2) / (n1 + n2);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / n1 + 1 / n2));
  return se > 0 ? (p2 - p1) / se : null;
}

/** Pure: health report from settled rows (oldest first). */
export function computeModelHealth(rows: HealthSnapshotRow[], now = new Date()): ModelHealthDto {
  const warnings: string[] = [];
  const byStrategy = new Map<string, HealthSnapshotRow[]>();
  for (const row of rows) {
    const list = byStrategy.get(row.strategy) ?? [];
    list.push(row);
    byStrategy.set(row.strategy, list);
  }

  const strategies: StrategyHealthDto[] = [...byStrategy.entries()].map(([strategy, list]) => {
    const decisive = list.filter((row) => row.outcomeStatus === "WIN" || row.outcomeStatus === "LOSS");
    const recent = decisive.slice(-RECENT_WINDOW);
    const baseline = decisive.slice(0, Math.max(0, decisive.length - RECENT_WINDOW));
    const recentRate = winRate(recent);
    const baselineRate = winRate(baseline);
    const enough = recent.length >= MIN_SAMPLE && baseline.length >= MIN_SAMPLE;
    const z = enough && recentRate !== null && baselineRate !== null ? twoProportionZ(baselineRate, baseline.length, recentRate, recent.length) : null;
    if (!enough) warnings.push(`${strategy}: ${decisive.length} settled outcomes - below the ${MIN_SAMPLE * 2} needed to judge drift`);
    return {
      strategy,
      baselineWinRate: baselineRate === null ? null : round(baselineRate),
      recentWinRate: recentRate === null ? null : round(recentRate),
      baselineSample: baseline.length,
      recentSample: recent.length,
      zScore: z === null ? null : round(z, 2),
      drift: z !== null && z < -2,
    };
  });

  // Probability-of-profit calibration.
  const withPop = rows.filter((row) => row.probabilityOfProfit !== null && (row.outcomeStatus === "WIN" || row.outcomeStatus === "LOSS"));
  const popBrierScore =
    withPop.length >= MIN_SAMPLE
      ? round(withPop.reduce((sum, row) => sum + ((row.probabilityOfProfit as number) / 100 - (row.outcomeStatus === "WIN" ? 1 : 0)) ** 2, 0) / withPop.length)
      : null;
  const popCalibration: CalibrationBinDto[] = [];
  for (const [from, to] of [[0, 40], [40, 60], [60, 80], [80, 101]] as const) {
    const bin = withPop.filter((row) => (row.probabilityOfProfit as number) >= from && (row.probabilityOfProfit as number) < to);
    if (bin.length === 0) continue;
    popCalibration.push({
      predictedFrom: from,
      predictedTo: Math.min(to, 100),
      meanPredicted: round(bin.reduce((sum, row) => sum + (row.probabilityOfProfit as number), 0) / bin.length / 100),
      actualWinRate: round(bin.filter((row) => row.outcomeStatus === "WIN").length / bin.length),
      count: bin.length,
    });
  }

  // Direction calls vs where the underlying actually settled.
  const directional = rows.filter(
    (row) => (row.predictedDirection === "UP" || row.predictedDirection === "DOWN") && row.spotAtSettlement !== null
  );
  const hits = directional.filter((row) => {
    const moved = Number(row.spotAtSettlement) - Number(row.spotPriceAtGeneration);
    return row.predictedDirection === "UP" ? moved > 0 : moved < 0;
  }).length;
  const directionHitRate = directional.length >= MIN_SAMPLE ? round(hits / directional.length) : null;
  const withProbUp = rows.filter((row) => row.predictedProbabilityUp !== null && row.spotAtSettlement !== null);
  const directionBrierScore =
    withProbUp.length >= MIN_SAMPLE
      ? round(
          withProbUp.reduce((sum, row) => {
            const up = Number(row.spotAtSettlement) > Number(row.spotPriceAtGeneration) ? 1 : 0;
            return sum + ((row.predictedProbabilityUp as number) - up) ** 2;
          }, 0) / withProbUp.length
        )
      : null;

  const recentDirectional = directional.slice(-RECENT_WINDOW);
  const recentHits = recentDirectional.filter((row) => {
    const moved = Number(row.spotAtSettlement) - Number(row.spotPriceAtGeneration);
    return row.predictedDirection === "UP" ? moved > 0 : moved < 0;
  }).length;
  const directionDrift = recentDirectional.length >= MIN_SAMPLE && recentHits / recentDirectional.length < 0.45;
  if (directionDrift) warnings.push(`Recent direction hit rate ${Math.round((recentHits / recentDirectional.length) * 100)}% is below 45%`);
  if (popBrierScore !== null && popBrierScore > 0.25) warnings.push(`Probability-of-profit Brier score ${popBrierScore} is worse than a coin flip`);

  const drift = strategies.some((item) => item.drift) || directionDrift || (popBrierScore !== null && popBrierScore > 0.25);
  const anyJudgeable = strategies.some((item) => item.zScore !== null) || directionHitRate !== null || popBrierScore !== null;

  return {
    status: drift ? "DRIFT" : anyJudgeable ? "OK" : "INSUFFICIENT_DATA",
    sampleSize: rows.length,
    strategies,
    popBrierScore,
    popCalibration,
    directionHitRate,
    directionSample: directional.length,
    directionBrierScore,
    warnings,
    computedAt: now.toISOString(),
  };
}

let cached: { health: ModelHealthDto; at: number } | null = null;
let refreshing: Promise<ModelHealthDto> | null = null;

export async function getModelHealth(force = false): Promise<ModelHealthDto> {
  if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.health;
  refreshing ??= snapshotRepository
    .findClosedForHealth()
    .then((rows) => {
      const health = computeModelHealth(onePerTrade(rows));
      cached = { health, at: Date.now() };
      return health;
    })
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

/** Non-blocking read for the hot scan path: last known drift flag, refreshing in the background. */
export function isDriftDetected(): boolean {
  if (!cached || Date.now() - cached.at >= CACHE_TTL_MS) {
    getModelHealth().catch((error) => logger.warn({ error }, "Model health refresh failed"));
  }
  return cached?.health.status === "DRIFT";
}
