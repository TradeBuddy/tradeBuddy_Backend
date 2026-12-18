import { logger } from "../utils/logger.js";
import { BadRequestError, NotFoundError } from "../utils/errors.js";
import { istDateKey } from "../utils/marketHours.js";
import { onePerTrade } from "../utils/onePerTrade.js";
import type { MetricGroupDto, PerformanceMetricsDto, OpportunitySnapshotDto } from "../models/opportunitySnapshot.model.js";
import type { StrategyLegDto, StrategyType } from "../models/strategy.model.js";
import * as snapshotRepository from "../repositories/opportunitySnapshot.repository.js";
import type { PerformanceSnapshotRow } from "../repositories/opportunitySnapshot.repository.js";
import * as candleRepository from "../repositories/candle.repository.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import { evaluatePnLAtPrice } from "./payoff.service.js";
import type { OpportunitySnapshot } from "@prisma/client";

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

export function mapSnapshotToDto(raw: OpportunitySnapshot): OpportunitySnapshotDto {
  return {
    id: raw.id,
    underlyingSymbol: raw.underlyingSymbol,
    strategy: raw.strategy as OpportunitySnapshotDto["strategy"],
    status: raw.status as OpportunitySnapshotDto["status"],
    score: raw.score,
    scoreBreakdown: raw.scoreBreakdown as unknown as OpportunitySnapshotDto["scoreBreakdown"],
    regimeCondition: raw.regimeCondition,
    regimeSentiment: raw.regimeSentiment,
    indiaVix: raw.indiaVix,
    eventRiskLevel: raw.eventRiskLevel,
    eventName: raw.eventName,
    legs: raw.legs as unknown as OpportunitySnapshotDto["legs"],
    netPremium: Number(raw.netPremium),
    maxLoss: raw.maxLoss !== null ? Number(raw.maxLoss) : null,
    maxProfit: raw.maxProfit !== null ? Number(raw.maxProfit) : null,
    breakevens: raw.breakevens as unknown as OpportunitySnapshotDto["breakevens"],
    riskRewardRatio: raw.riskRewardRatio,
    spotPriceAtGeneration: Number(raw.spotPriceAtGeneration),
    expiry: raw.expiry instanceof Date ? raw.expiry.toISOString() : String(raw.expiry),
    generatedAt: raw.generatedAt instanceof Date ? raw.generatedAt.toISOString() : String(raw.generatedAt),
    outcomeStatus: raw.outcomeStatus as OpportunitySnapshotDto["outcomeStatus"],
    realizedPnl: raw.realizedPnl !== null ? Number(raw.realizedPnl) : null,
    maxFavourableExcursion: raw.maxFavourableExcursion !== null ? Number(raw.maxFavourableExcursion) : null,
    maxAdverseExcursion: raw.maxAdverseExcursion !== null ? Number(raw.maxAdverseExcursion) : null,
    closedAt: raw.closedAt ? (raw.closedAt instanceof Date ? raw.closedAt.toISOString() : String(raw.closedAt)) : null,
    outcomeNotes: raw.outcomeNotes,
    createdAt: raw.createdAt instanceof Date ? raw.createdAt.toISOString() : String(raw.createdAt),
    updatedAt: raw.updatedAt instanceof Date ? raw.updatedAt.toISOString() : String(raw.updatedAt),
  };
}

const isSettled = (row: PerformanceSnapshotRow) => row.outcomeStatus === "WIN" || row.outcomeStatus === "LOSS" || row.outcomeStatus === "EXPIRED";

/** `trades`: the settled rows that count, one per trade - picked over all rows, so the groups add up to the overall figures. */
function calculateGroupMetrics(category: string, items: PerformanceSnapshotRow[], trades: Set<PerformanceSnapshotRow>): MetricGroupDto {
  const totalSetups = items.length;
  const readySetups = items.filter((item) => item.status === "READY").length;
  const closedItems = items.filter((item) => trades.has(item));
  const wins = closedItems.filter((item) => item.outcomeStatus === "WIN").length;
  const losses = closedItems.filter((item) => item.outcomeStatus === "LOSS").length;
  const closedTrades = closedItems.length;

  const winRatePercent = closedTrades > 0 ? round2((wins / closedTrades) * 100) : 0;

  const realizedPnls = closedItems.map((item) => (item.realizedPnl !== null ? Number(item.realizedPnl) : 0));
  const avgRealizedPnl = realizedPnls.length > 0 ? round2(realizedPnls.reduce((a, b) => a + b, 0) / realizedPnls.length) : 0;

  const mfes = closedItems.map((item) => (item.maxFavourableExcursion !== null ? Number(item.maxFavourableExcursion) : 0));
  const avgMfe = mfes.length > 0 ? round2(mfes.reduce((a, b) => a + b, 0) / mfes.length) : 0;

  const maes = closedItems.map((item) => (item.maxAdverseExcursion !== null ? Number(item.maxAdverseExcursion) : 0));
  const avgMae = maes.length > 0 ? round2(maes.reduce((a, b) => a + b, 0) / maes.length) : 0;

  const grossProfit = realizedPnls.filter((p) => p > 0).reduce((a, b) => a + b, 0);
  const grossLoss = Math.abs(realizedPnls.filter((p) => p < 0).reduce((a, b) => a + b, 0));
  const profitFactor = grossLoss > 0 ? round2(grossProfit / grossLoss) : grossProfit > 0 ? null : null;

  return {
    category,
    totalSetups,
    readySetups,
    closedTrades,
    wins,
    losses,
    winRatePercent,
    avgRealizedPnl,
    avgMfe,
    avgMae,
    profitFactor,
  };
}

export async function getPerformanceMetrics(filter?: {
  from?: Date;
  to?: Date;
  underlyingSymbol?: string;
  strategy?: string;
}): Promise<PerformanceMetricsDto> {
  try {
    const snapshots = await snapshotRepository.getAllCompletedSnapshots(filter);

    const totalSetupsGenerated = snapshots.length;
    const readySetupsCount = snapshots.filter((s) => s.status === "READY").length;
    const watchSetupsCount = snapshots.filter((s) => s.status === "WATCH").length;
    const emergingSetupsCount = snapshots.filter((s) => s.status === "EMERGING").length;
    const pendingEvaluationCount = snapshots.filter((s) => s.outcomeStatus === "PENDING").length;

    const closed = onePerTrade(snapshots.filter(isSettled));
    const trades = new Set(closed);
    const wins = closed.filter((s) => s.outcomeStatus === "WIN").length;
    const losses = closed.filter((s) => s.outcomeStatus === "LOSS").length;
    const closedTradesCount = closed.length;
    const winRatePercent = closedTradesCount > 0 ? round2((wins / closedTradesCount) * 100) : 0;

    const realizedPnls = closed.map((s) => (s.realizedPnl !== null ? Number(s.realizedPnl) : 0));
    const totalRealizedPnl = round2(realizedPnls.reduce((a, b) => a + b, 0));
    const avgRealizedPnl = realizedPnls.length > 0 ? round2(totalRealizedPnl / realizedPnls.length) : 0;

    const mfes = closed.map((s) => (s.maxFavourableExcursion !== null ? Number(s.maxFavourableExcursion) : 0));
    const avgMaxFavourableExcursion = mfes.length > 0 ? round2(mfes.reduce((a, b) => a + b, 0) / mfes.length) : 0;

    const maes = closed.map((s) => (s.maxAdverseExcursion !== null ? Number(s.maxAdverseExcursion) : 0));
    const avgMaxAdverseExcursion = maes.length > 0 ? round2(maes.reduce((a, b) => a + b, 0) / maes.length) : 0;

    const grossProfit = realizedPnls.filter((p) => p > 0).reduce((a, b) => a + b, 0);
    const grossLoss = Math.abs(realizedPnls.filter((p) => p < 0).reduce((a, b) => a + b, 0));
    const profitFactor = grossLoss > 0 ? round2(grossProfit / grossLoss) : null;

    // Grouping by Strategy
    const byStrategyMap = new Map<string, PerformanceSnapshotRow[]>();
    for (const s of snapshots) {
      const list = byStrategyMap.get(s.strategy) ?? [];
      list.push(s);
      byStrategyMap.set(s.strategy, list);
    }
    const byStrategy = Array.from(byStrategyMap.entries()).map(([k, v]) => calculateGroupMetrics(k, v, trades));

    // Grouping by Regime
    const byRegimeMap = new Map<string, PerformanceSnapshotRow[]>();
    for (const s of snapshots) {
      const list = byRegimeMap.get(s.regimeCondition) ?? [];
      list.push(s);
      byRegimeMap.set(s.regimeCondition, list);
    }
    const byRegime = Array.from(byRegimeMap.entries()).map(([k, v]) => calculateGroupMetrics(k, v, trades));

    // Grouping by VIX Tier
    const byVixMap = new Map<string, PerformanceSnapshotRow[]>();
    for (const s of snapshots) {
      const vix = s.indiaVix;
      const tier = vix === null ? "UNKNOWN" : vix < 13 ? "LOW (<13)" : vix <= 18 ? "MODERATE (13-18)" : "HIGH (>18)";
      const list = byVixMap.get(tier) ?? [];
      list.push(s);
      byVixMap.set(tier, list);
    }
    const byVixTier = Array.from(byVixMap.entries()).map(([k, v]) => calculateGroupMetrics(k, v, trades));

    // Grouping by Underlying
    const byUnderlyingMap = new Map<string, PerformanceSnapshotRow[]>();
    for (const s of snapshots) {
      const list = byUnderlyingMap.get(s.underlyingSymbol) ?? [];
      list.push(s);
      byUnderlyingMap.set(s.underlyingSymbol, list);
    }
    const byUnderlying = Array.from(byUnderlyingMap.entries()).map(([k, v]) => calculateGroupMetrics(k, v, trades));

    // Grouping by Expiry Distance
    const byExpiryMap = new Map<string, PerformanceSnapshotRow[]>();
    for (const s of snapshots) {
      const days = (s.expiry.getTime() - s.generatedAt.getTime()) / (1000 * 60 * 60 * 24);
      const tier = days < 7 ? "SHORT (<7d)" : days <= 35 ? "MEDIUM (7-35d)" : "LONG (>35d)";
      const list = byExpiryMap.get(tier) ?? [];
      list.push(s);
      byExpiryMap.set(tier, list);
    }
    const byExpiryDistance = Array.from(byExpiryMap.entries()).map(([k, v]) => calculateGroupMetrics(k, v, trades));

    return {
      overall: {
        totalSetupsGenerated,
        readySetupsCount,
        watchSetupsCount,
        emergingSetupsCount,
        pendingEvaluationCount,
        closedTradesCount,
        wins,
        losses,
        winRatePercent,
        totalRealizedPnl,
        avgRealizedPnl,
        avgMaxFavourableExcursion,
        avgMaxAdverseExcursion,
        profitFactor,
      },
      byStrategy,
      byRegime,
      byVixTier,
      byUnderlying,
      byExpiryDistance,
      computedAt: new Date().toISOString(),
    };
  } catch (error) {
    logger.error({ error }, "Failed to compute performance metrics");
    throw error;
  }
}

export interface HistoricalWinRateStats {
  sampleSize: number;
  winRatePercent: number;
}

// scoring.service.ts's historical-performance Confidence Engine factor looks
// this up once per strategy per radar scan tick (every 3s - see
// radar.service.ts's startRadarScanner) - a longer TTL than
// technicalContext.service.ts's is fine since closed-trade counts only grow
// as pending snapshots get evaluated, not every tick.
const winRateCache = new Map<string, { stats: HistoricalWinRateStats; cachedAt: number }>();
const WIN_RATE_CACHE_TTL_MS = 5 * 60_000;

/**
 * This strategy+regime combination's own track record, for
 * scoring.service.ts to nudge the Confidence Score by. Never throws - too
 * few closed trades (or a DB hiccup) reports sampleSize 0, which the caller
 * treats as "not enough history to say anything yet", not a score penalty.
 */
export async function getHistoricalWinRate(strategy: string, regimeCondition: string): Promise<HistoricalWinRateStats> {
  const key = `${strategy}:${regimeCondition}`;
  const cached = winRateCache.get(key);
  const now = Date.now();
  if (cached && now - cached.cachedAt < WIN_RATE_CACHE_TTL_MS) {
    return cached.stats;
  }

  try {
    const { wins, losses, sampleSize } = await snapshotRepository.getOutcomeStats(strategy, regimeCondition);
    // EXPIRED (closed flat at evaluation) counts toward the sample size but
    // not toward win rate either way - it's neither a win nor a loss.
    const decisive = wins + losses;
    const winRatePercent = decisive > 0 ? round2((wins / decisive) * 100) : 0;
    const stats: HistoricalWinRateStats = { sampleSize, winRatePercent };
    winRateCache.set(key, { stats, cachedAt: now });
    return stats;
  } catch (error) {
    logger.warn({ error, strategy, regimeCondition }, "Failed to fetch historical win rate - treating as no data");
    return { sampleSize: 0, winRatePercent: 0 };
  }
}

/**
 * Outcome simulation & evaluation logic against underlying candles
 */
export async function evaluateSnapshotOutcome(snapshotId: string): Promise<OpportunitySnapshotDto> {
  const snapshot = await snapshotRepository.findById(snapshotId);
  if (!snapshot) {
    throw new NotFoundError(`Opportunity snapshot '${snapshotId}' not found`);
  }

  const instrument = await instrumentRepository.findBySymbol(snapshot.underlyingSymbol);
  if (!instrument) {
    throw new NotFoundError(`Instrument '${snapshot.underlyingSymbol}' not found for evaluation`);
  }

  const legs = snapshot.legs as unknown as StrategyLegDto[];
  const strategy = snapshot.strategy as StrategyType;
  const lotSize = legs[0]?.lotSize ?? 1;
  // Settlement is at the earliest leg expiry (a calendar's front month).
  const settlement = new Date(Math.min(snapshot.expiry.getTime(), ...legs.map((leg) => new Date(leg.expiry).getTime())));

  // An outcome can only be known once the position has actually settled -
  // pricing it earlier records a result the trade never had.
  // Expiries are stored as a date (midnight UTC = 05:30 IST): the contract trades until that day's 15:30 IST close.
  // The exchange's closing price is worked out after that (17 Dec 2026: SENSEX 83,641.06 at 15:35, 83,586.55 by 15:56).
  const settlementDay = istDateKey(settlement);
  const settlementClose = new Date(`${settlementDay}T16:15:00+05:30`);
  if (settlementClose.getTime() > Date.now()) {
    throw new BadRequestError(`Opportunity snapshot '${snapshotId}' hasn't reached expiry yet - its outcome can't be evaluated`);
  }

  // Strictly the window the prediction was live for: generation -> expiry.
  // Never anything after expiry (future data) and never before generation.
  // Daily candles are stamped at IST midnight (18:30 UTC the day before), so
  // query with a margin and filter by IST trading date.
  const generationDay = istDateKey(snapshot.generatedAt);
  const margin = 36 * 60 * 60 * 1000;
  const candles = (
    await candleRepository.findRange(instrument.id, "day", new Date(snapshot.generatedAt.getTime() - margin), new Date(settlement.getTime() + margin))
  ).filter((candle) => {
    const day = istDateKey(new Date(candle.timestamp));
    return day >= generationDay && day <= settlementDay;
  });

  const lastCandle = candles[candles.length - 1];
  if (!lastCandle || istDateKey(new Date(lastCandle.timestamp)) !== settlementDay) {
    throw new BadRequestError(
      `No daily candle for ${snapshot.underlyingSymbol} on the settlement date ${settlementDay} - sync candles before evaluating this outcome`
    );
  }

  // The day's candle is stored while the session is still running; until it is rewritten after the close, its "close" is
  // only the price at the time it was saved.
  if (lastCandle.updatedAt < settlementClose) {
    throw new BadRequestError(`The ${settlementDay} daily candle for ${snapshot.underlyingSymbol} was saved before the closing price was final (16:15 IST) - sync candles before evaluating this outcome`);
  }

  const entrySpot = Number(snapshot.spotPriceAtGeneration);
  let mfe = 0; // Max Favourable Excursion (best-case payoff seen, >= 0)
  let mae = 0; // Max Adverse Excursion (worst-case drawdown magnitude, >= 0)

  // Replays the strategy's own expiry payoff at each session's high/low -
  // strategy-shape-aware (an Iron Condor's worst case is a big move either
  // way). The generation day's own high/low can predate the prediction, so
  // only its close counts.
  for (const c of candles) {
    const isGenerationDay = istDateKey(new Date(c.timestamp)) === generationDay;
    const prices = isGenerationDay ? [Number(c.close)] : [Number(c.high), Number(c.low)];
    for (const price of prices) {
      const pnl = evaluatePnLAtPrice(strategy, legs, price, lotSize);
      mfe = Math.max(mfe, pnl);
      mae = Math.max(mae, -pnl);
    }
  }

  const finalSpot = Number(lastCandle.close);
  const realizedPnl = evaluatePnLAtPrice(strategy, legs, finalSpot, lotSize);
  const outcomeStatus: "WIN" | "LOSS" | "EXPIRED" = realizedPnl > 0 ? "WIN" : realizedPnl < 0 ? "LOSS" : "EXPIRED";

  const updated = await snapshotRepository.updateOutcome(snapshotId, {
    outcomeStatus,
    realizedPnl: round2(realizedPnl),
    maxFavourableExcursion: round2(mfe),
    maxAdverseExcursion: round2(mae),
    spotAtSettlement: finalSpot,
    outcomeNotes: `Settled at ${settlementDay} against ${candles.length} session candles (generation to expiry only). Spot moved from ${entrySpot} to ${finalSpot}.`,
  });

  return mapSnapshotToDto(updated);
}

/**
 * Settles up to `limit` expired predictions. A row that can't be settled yet (most often: the settlement day's
 * candle hasn't synced) is skipped, not retried at the head of the queue - otherwise the oldest such rows were
 * picked every run forever and nothing behind them ever settled. Scans at most `maxScan` rows per run.
 */
export async function evaluateBatchPendingSnapshots(limit = 20, maxScan = 2000): Promise<{ evaluated: number; results: OpportunitySnapshotDto[]; skipped: number }> {
  const results: OpportunitySnapshotDto[] = [];
  let skipped = 0;
  let scanned = 0;
  let cursor: { generatedAt: Date; id: string } | undefined;
  const pageSize = Math.max(limit, 100);
  while (results.length < limit && scanned < maxScan) {
    const page = await snapshotRepository.findPendingForEvaluation(pageSize, new Date(), cursor);
    if (page.length === 0) break;
    for (const s of page) {
      if (results.length >= limit) break;
      scanned++;
      try {
        results.push(await evaluateSnapshotOutcome(s.id));
      } catch (error) {
        skipped++;
        logger.debug({ error, id: s.id }, "Snapshot not settleable yet - skipped this run");
      }
    }
    const last = page[page.length - 1];
    cursor = { generatedAt: last.generatedAt, id: last.id };
    if (page.length < pageSize) break;
  }
  if (skipped > 0) logger.warn({ skipped, settled: results.length }, "Some expired predictions couldn't be settled yet (usually a missing settlement-day candle)");

  return {
    evaluated: results.length,
    results,
    skipped,
  };
}
