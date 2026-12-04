import { logger } from "../utils/logger.js";
import * as snapshotRepository from "../repositories/opportunitySnapshot.repository.js";
import type { SimilaritySnapshotRow } from "../repositories/opportunitySnapshot.repository.js";
import type { SimilarCasesDto, StrategyType } from "../models/strategy.model.js";

/**
 * Case retrieval (rulebook Part 69 "similar historical conditions"): the
 * settled predictions of the same strategy whose conditions were closest to
 * now - regime, sentiment, predicted direction, VIX, days to expiry, score.
 * Outcomes are normalised as return on risk (realized P&L / max loss) so a
 * NIFTY and a stock setup are comparable. Tiny samples are labelled as such
 * rather than presented as evidence (Part 70).
 */
export interface CaseQuery {
  strategy: StrategyType;
  regimeCondition: string;
  regimeSentiment: string;
  predictedDirection: string | null;
  indiaVix: number | null;
  daysToExpiry: number | null;
  score: number | null;
}

const K = 40;
const MAX_DISTANCE = 2.5;
const MIN_FOR_LOW = 10;
const MIN_FOR_OK = 30;
const CACHE_TTL_MS = 5 * 60_000;

const family = (sentiment: string) => (sentiment.includes("BULLISH") ? "BULL" : sentiment.includes("BEARISH") ? "BEAR" : "NEUTRAL");

function numericGap(a: number | null, b: number | null, scale: number): number {
  if (a === null || b === null || !Number.isFinite(a) || !Number.isFinite(b)) return 0.5;
  return Math.min(1, Math.abs(a - b) / scale);
}

export function caseDistance(query: CaseQuery, row: SimilaritySnapshotRow): number {
  const dte = (row.expiry.getTime() - row.generatedAt.getTime()) / 86_400_000;
  return (
    (row.regimeCondition === query.regimeCondition ? 0 : 1) +
    (family(row.regimeSentiment) === family(query.regimeSentiment) ? 0 : 0.5) +
    (query.predictedDirection === null || row.predictedDirection === null ? 0.25 : row.predictedDirection === query.predictedDirection ? 0 : 0.5) +
    numericGap(query.indiaVix, row.indiaVix, 5) +
    numericGap(query.daysToExpiry, dte, 10) +
    numericGap(query.score, row.score, 25)
  );
}

/**
 * Legacy data re-recorded the same setup every few seconds. One setup =
 * one prediction version, or (for pre-lifecycle rows) one underlying +
 * expiry + generation day.
 */
function setupKey(row: SimilaritySnapshotRow): string {
  return row.predictionKey
    ? `${row.predictionKey}#${row.version}`
    : `${row.underlyingSymbol}|${row.expiry.toISOString().slice(0, 10)}|${row.generatedAt.toISOString().slice(0, 10)}`;
}

const round = (value: number, digits = 3) => Math.round(value * 10 ** digits) / 10 ** digits;

/** Pure: nearest settled cases -> outcome statistics. */
export function summarizeSimilarCases(query: CaseQuery, rows: SimilaritySnapshotRow[]): SimilarCasesDto {
  const unique = [...new Map(rows.map((row) => [setupKey(row), row])).values()];
  const nearest = unique
    .map((row) => ({ row, distance: caseDistance(query, row) }))
    .filter((item) => item.distance <= MAX_DISTANCE)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, K);

  const decisive = nearest.filter(({ row }) => row.outcomeStatus === "WIN" || row.outcomeStatus === "LOSS");
  const wins = decisive.filter(({ row }) => row.outcomeStatus === "WIN");
  const weight = (distance: number) => 1 / (1 + distance);
  const totalWeight = decisive.reduce((sum, item) => sum + weight(item.distance), 0);
  const returns = nearest
    .filter(({ row }) => row.realizedPnl !== null && row.maxLoss !== null && Number(row.maxLoss) > 0)
    .map(({ row }) => Number(row.realizedPnl) / Number(row.maxLoss));

  const sampleSize = nearest.length;
  const reliability: SimilarCasesDto["reliability"] = sampleSize < MIN_FOR_LOW ? "INSUFFICIENT" : sampleSize < MIN_FOR_OK ? "LOW" : "OK";
  const winRate = decisive.length ? round(wins.length / decisive.length) : null;
  const avgReturnOnRisk = returns.length ? round(returns.reduce((a, b) => a + b, 0) / returns.length) : null;

  return {
    sampleSize,
    decisiveSample: decisive.length,
    winRate,
    weightedWinRate: totalWeight > 0 ? round(wins.reduce((sum, item) => sum + weight(item.distance), 0) / totalWeight) : null,
    avgReturnOnRisk,
    worstReturnOnRisk: returns.length ? round(Math.min(...returns)) : null,
    reliability,
    examples: nearest.slice(0, 3).map(({ row, distance }) => ({
      underlyingSymbol: row.underlyingSymbol,
      date: row.generatedAt.toISOString().slice(0, 10),
      regimeCondition: row.regimeCondition,
      outcome: row.outcomeStatus,
      returnOnRisk: row.realizedPnl !== null && row.maxLoss !== null && Number(row.maxLoss) > 0 ? round(Number(row.realizedPnl) / Number(row.maxLoss)) : null,
      distance: round(distance, 2),
    })),
    summary:
      reliability === "INSUFFICIENT"
        ? `Only ${sampleSize} similar past ${sampleSize === 1 ? "setup" : "setups"} - not enough to be evidence either way.`
        : `${sampleSize} similar past setups: ${winRate !== null ? `${Math.round(winRate * 100)}% won` : "no decisive outcomes"}` +
          (avgReturnOnRisk !== null ? `, average ${Math.round(avgReturnOnRisk * 100)}% return on risk` : "") +
          (reliability === "LOW" ? " (small sample - weak evidence)." : "."),
  };
}

const poolCache = new Map<string, { rows: SimilaritySnapshotRow[]; at: number }>();

async function candidatePool(strategy: StrategyType): Promise<SimilaritySnapshotRow[]> {
  const cached = poolCache.get(strategy);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.rows;
  const rows = await snapshotRepository.findSettledForSimilarity(strategy);
  poolCache.set(strategy, { rows, at: Date.now() });
  return rows;
}

/** Never throws - a DB problem reports an empty (INSUFFICIENT) history, not an error. */
export async function findSimilarCases(query: CaseQuery): Promise<SimilarCasesDto> {
  try {
    return summarizeSimilarCases(query, await candidatePool(query.strategy));
  } catch (error) {
    logger.warn({ error, strategy: query.strategy }, "Similar-case retrieval failed - treating history as unavailable");
    return summarizeSimilarCases(query, []);
  }
}

export function clearSimilarCasesCache(): void {
  poolCache.clear();
}
