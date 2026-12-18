import type { OpportunitySnapshot, OpportunityStatus, OutcomeStatus, Prisma } from "@prisma/client";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";
import type { ListSnapshotsQueryInput, UpdateSnapshotOutcomeInput } from "../models/opportunitySnapshot.model.js";

export async function createSnapshot(data: {
  underlyingSymbol: string;
  strategy: string;
  status: OpportunityStatus;
  score: number;
  scoreBreakdown: Record<string, unknown>;
  regimeCondition: string;
  regimeSentiment: string;
  indiaVix: number | null;
  eventRiskLevel: string | null;
  eventName: string | null;
  legs: Record<string, unknown>[];
  netPremium: number;
  maxLoss: number | null;
  maxProfit: number | null;
  breakevens: number[];
  riskRewardRatio: number | null;
  spotPriceAtGeneration: number;
  expiry: Date;
  generatedAt?: Date;
  predictionKey?: string;
  version?: number;
  dataQualityScore?: number | null;
  probabilityOfProfit?: number | null;
  predictedDirection?: string | null;
  predictedProbabilityUp?: number | null;
  /** The model's expected P&L after costs per lot at detection (opportunityRanking.computeExpectedEdge). */
  expectedNetEdge?: number | null;
}): Promise<OpportunitySnapshot> {
  try {
    return await prisma.opportunitySnapshot.create({
      data: {
        underlyingSymbol: data.underlyingSymbol,
        strategy: data.strategy,
        status: data.status,
        score: data.score,
        scoreBreakdown: data.scoreBreakdown as unknown as Prisma.InputJsonValue,
        regimeCondition: data.regimeCondition,
        regimeSentiment: data.regimeSentiment,
        indiaVix: data.indiaVix,
        eventRiskLevel: data.eventRiskLevel,
        eventName: data.eventName,
        legs: data.legs as unknown as Prisma.InputJsonValue,
        netPremium: data.netPremium,
        maxLoss: data.maxLoss,
        maxProfit: data.maxProfit,
        breakevens: data.breakevens as unknown as Prisma.InputJsonValue,
        riskRewardRatio: data.riskRewardRatio,
        spotPriceAtGeneration: data.spotPriceAtGeneration,
        expiry: data.expiry,
        generatedAt: data.generatedAt ?? new Date(),
        outcomeStatus: "PENDING",
        predictionKey: data.predictionKey,
        version: data.version ?? 1,
        dataQualityScore: data.dataQualityScore ?? null,
        probabilityOfProfit: data.probabilityOfProfit ?? null,
        predictedDirection: data.predictedDirection ?? null,
        predictedProbabilityUp: data.predictedProbabilityUp ?? null,
        expectedNetEdge: data.expectedNetEdge ?? null,
        lastValidatedAt: data.generatedAt ?? new Date(),
      },
    });
  } catch (error) {
    logger.error({ error, symbol: data.underlyingSymbol, strategy: data.strategy }, "Failed to create opportunity snapshot");
    throw new DatabaseError("Failed to save opportunity snapshot");
  }
}

export async function findById(id: string): Promise<OpportunitySnapshot | null> {
  try {
    return await prisma.opportunitySnapshot.findUnique({
      where: { id },
    });
  } catch (error) {
    logger.error({ error, id }, "Failed to find opportunity snapshot by id");
    throw new DatabaseError("Failed to fetch opportunity snapshot");
  }
}

export async function findMany(
  filter: ListSnapshotsQueryInput
): Promise<{ items: OpportunitySnapshot[]; total: number; page: number; limit: number; totalPages: number }> {
  try {
    const where: Prisma.OpportunitySnapshotWhereInput = {};

    if (filter.underlyingSymbol) {
      where.underlyingSymbol = filter.underlyingSymbol;
    }
    if (filter.strategy) {
      where.strategy = filter.strategy;
    }
    if (filter.regimeCondition) {
      where.regimeCondition = filter.regimeCondition;
    }
    if (filter.status) {
      where.status = filter.status;
    }
    if (filter.outcomeStatus) {
      where.outcomeStatus = filter.outcomeStatus;
    }
    if (filter.from || filter.to) {
      where.generatedAt = {};
      if (filter.from) where.generatedAt.gte = new Date(filter.from);
      if (filter.to) where.generatedAt.lte = new Date(filter.to);
    }

    const page = filter.page || 1;
    const limit = filter.limit || 20;
    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      prisma.opportunitySnapshot.findMany({
        where,
        orderBy: { generatedAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.opportunitySnapshot.count({ where }),
    ]);

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    };
  } catch (error) {
    logger.error({ error, filter }, "Failed to find opportunity snapshots");
    throw new DatabaseError("Failed to fetch opportunity snapshots");
  }
}

export async function updateOutcome(
  id: string,
  data: UpdateSnapshotOutcomeInput
): Promise<OpportunitySnapshot> {
  try {
    return await prisma.opportunitySnapshot.update({
      where: { id },
      data: {
        outcomeStatus: data.outcomeStatus as OutcomeStatus,
        realizedPnl: data.realizedPnl !== undefined ? data.realizedPnl : undefined,
        maxFavourableExcursion: data.maxFavourableExcursion !== undefined ? data.maxFavourableExcursion : undefined,
        maxAdverseExcursion: data.maxAdverseExcursion !== undefined ? data.maxAdverseExcursion : undefined,
        outcomeNotes: data.outcomeNotes !== undefined ? data.outcomeNotes : undefined,
        spotAtSettlement: data.spotAtSettlement,
        closedAt: data.outcomeStatus !== "PENDING" ? new Date() : null,
      },
    });
  } catch (error) {
    logger.error({ error, id }, "Failed to update opportunity outcome");
    throw new DatabaseError("Failed to update opportunity outcome");
  }
}

/** Lifecycle update for one prediction version - status transitions, validation heartbeat, invalidation. */
export async function updateLifecycle(
  id: string,
  data: { status?: OpportunityStatus; lastValidatedAt?: Date; invalidatedAt?: Date; invalidationReason?: string; score?: number }
): Promise<void> {
  try {
    await prisma.opportunitySnapshot.update({ where: { id }, data });
  } catch (error) {
    logger.error({ error, id }, "Failed to update opportunity lifecycle");
    throw new DatabaseError("Failed to update opportunity lifecycle");
  }
}

/** How the prediction fit each trader type's timeframes when it appeared (timeframeSignal.service timeframeFitsAt). */
export async function updateTimeframeFits(id: string, fits: Prisma.InputJsonObject): Promise<void> {
  try {
    await prisma.opportunitySnapshot.update({ where: { id }, data: { timeframeFits: fits } });
  } catch (error) {
    logger.error({ error, id }, "Failed to save timeframe fits");
    throw new DatabaseError("Failed to save timeframe fits");
  }
}

/** Predictions still live (not invalidated, not past expiry) - used to rebuild lifecycle state after a restart. */
/**
 * Counts recommendations generated within [from, to): the total published and
 * how many are currently actionable (READY). Used by the end-of-day report so
 * its "recommendations" line reflects what the radar actually surfaced, rather
 * than a stubbed zero.
 */
export async function tallyGeneratedBetween(from: Date, to: Date): Promise<{ total: number; actionable: number }> {
  try {
    const where: Prisma.OpportunitySnapshotWhereInput = { generatedAt: { gte: from, lt: to } };
    const [total, actionable] = await Promise.all([
      prisma.opportunitySnapshot.count({ where }),
      prisma.opportunitySnapshot.count({ where: { ...where, status: "READY" } }),
    ]);
    return { total, actionable };
  } catch (error) {
    logger.error({ error, from, to }, "Failed to tally generated opportunity snapshots");
    throw new DatabaseError("Failed to tally generated opportunity snapshots");
  }
}

export async function findActivePredictions(now = new Date()): Promise<OpportunitySnapshot[]> {
  try {
    return await prisma.opportunitySnapshot.findMany({
      where: {
        invalidatedAt: null,
        predictionKey: { not: null },
        status: { in: ["WATCH", "READY", "WEAKENING"] },
        expiry: { gt: now },
      },
      orderBy: { version: "desc" },
    });
  } catch (error) {
    logger.error({ error }, "Failed to load active predictions");
    throw new DatabaseError("Failed to load active predictions");
  }
}

/**
 * Only predictions whose expiry has actually passed - an outcome priced
 * before expiry would record a result the trade never had.
 */
/** `after`: continue past this row (oldest first) - so rows that can't be settled yet don't block the ones behind them. */
export async function findPendingForEvaluation(limit = 50, now = new Date(), after?: { generatedAt: Date; id: string }): Promise<OpportunitySnapshot[]> {
  try {
    return await prisma.opportunitySnapshot.findMany({
      where: after
        ? { outcomeStatus: "PENDING", expiry: { lt: now }, OR: [{ generatedAt: { gt: after.generatedAt } }, { generatedAt: after.generatedAt, id: { gt: after.id } }] }
        : { outcomeStatus: "PENDING", expiry: { lt: now } },
      orderBy: [{ generatedAt: "asc" }, { id: "asc" }],
      take: limit,
    });
  } catch (error) {
    logger.error({ error }, "Failed to find pending snapshots for evaluation");
    throw new DatabaseError("Failed to fetch pending snapshots");
  }
}

export const HEALTH_SNAPSHOT_SELECT = {
  underlyingSymbol: true,
  expiry: true,
  generatedAt: true,
  strategy: true,
  regimeCondition: true,
  outcomeStatus: true,
  closedAt: true,
  probabilityOfProfit: true,
  predictedDirection: true,
  predictedProbabilityUp: true,
  spotPriceAtGeneration: true,
  spotAtSettlement: true,
} satisfies Prisma.OpportunitySnapshotSelect;

export type HealthSnapshotRow = Prisma.OpportunitySnapshotGetPayload<{ select: typeof HEALTH_SNAPSHOT_SELECT }>;

/** Settled outcomes, oldest first - the model-health monitor's input. */
export async function findClosedForHealth(limit = 5000): Promise<HealthSnapshotRow[]> {
  try {
    const rows = await prisma.opportunitySnapshot.findMany({
      where: { outcomeStatus: { in: ["WIN", "LOSS", "EXPIRED"] }, closedAt: { not: null } },
      select: HEALTH_SNAPSHOT_SELECT,
      orderBy: { closedAt: "desc" },
      take: limit,
    });
    return rows.reverse();
  } catch (error) {
    logger.error({ error }, "Failed to load closed snapshots for model health");
    throw new DatabaseError("Failed to load model-health data");
  }
}

export const SIMILARITY_SNAPSHOT_SELECT = {
  underlyingSymbol: true,
  strategy: true,
  regimeCondition: true,
  regimeSentiment: true,
  indiaVix: true,
  predictedDirection: true,
  score: true,
  expiry: true,
  generatedAt: true,
  outcomeStatus: true,
  realizedPnl: true,
  maxLoss: true,
  predictionKey: true,
  version: true,
} satisfies Prisma.OpportunitySnapshotSelect;

export type SimilaritySnapshotRow = Prisma.OpportunitySnapshotGetPayload<{ select: typeof SIMILARITY_SNAPSHOT_SELECT }>;

/** Settled outcomes for one strategy, newest first - the similar-case retriever's candidate pool. */
export async function findSettledForSimilarity(strategy: string, limit = 3000): Promise<SimilaritySnapshotRow[]> {
  try {
    return await prisma.opportunitySnapshot.findMany({
      where: { strategy, outcomeStatus: { in: ["WIN", "LOSS", "EXPIRED"] } },
      select: SIMILARITY_SNAPSHOT_SELECT,
      orderBy: { generatedAt: "desc" },
      take: limit,
    });
  } catch (error) {
    logger.error({ error, strategy }, "Failed to load settled snapshots for similarity");
    throw new DatabaseError("Failed to load similar cases");
  }
}

/** Closed-trade (WIN/LOSS/EXPIRED) counts for one strategy+regime-condition combination - the Confidence Engine's historical-performance factor input. */
export async function getOutcomeStats(
  strategy: string,
  regimeCondition: string
): Promise<{ wins: number; losses: number; expired: number; sampleSize: number }> {
  try {
    // One sample per distinct setup (underlying + expiry + version chain),
    // not per row: legacy data has the same setup re-recorded every few
    // seconds, which would otherwise make one trade look like hundreds.
    const rows = await prisma.opportunitySnapshot.groupBy({
      by: ["outcomeStatus", "underlyingSymbol", "expiry"],
      where: { strategy, regimeCondition, outcomeStatus: { in: ["WIN", "LOSS", "EXPIRED"] } },
    });

    const counts = { wins: 0, losses: 0, expired: 0 };
    for (const row of rows) {
      if (row.outcomeStatus === "WIN") counts.wins++;
      else if (row.outcomeStatus === "LOSS") counts.losses++;
      else if (row.outcomeStatus === "EXPIRED") counts.expired++;
    }

    return { ...counts, sampleSize: counts.wins + counts.losses + counts.expired };
  } catch (error) {
    logger.error({ error, strategy, regimeCondition }, "Failed to fetch opportunity outcome stats");
    throw new DatabaseError("Failed to fetch historical outcome stats");
  }
}

/**
 * The only columns the performance statistics read. Deliberately excludes the
 * heavy JSON ones (legs, scoreBreakdown, breakevens, notes...): this table
 * grows by thousands of rows a day (~290k rows / 400 MB here), and loading
 * every column of every row made the query result too big for the Prisma
 * engine to hand back at all ("Failed to convert rust `String` into napi
 * `string`") - surfacing as a DATABASE_ERROR on the admin analytics endpoint.
 */
export const PERFORMANCE_SNAPSHOT_SELECT = {
  status: true,
  outcomeStatus: true,
  realizedPnl: true,
  maxFavourableExcursion: true,
  maxAdverseExcursion: true,
  strategy: true,
  regimeCondition: true,
  indiaVix: true,
  underlyingSymbol: true,
  expiry: true,
  generatedAt: true,
} satisfies Prisma.OpportunitySnapshotSelect;

export type PerformanceSnapshotRow = Prisma.OpportunitySnapshotGetPayload<{ select: typeof PERFORMANCE_SNAPSHOT_SELECT }>;

export async function getAllCompletedSnapshots(filter?: {
  from?: Date;
  to?: Date;
  underlyingSymbol?: string;
  strategy?: string;
}): Promise<PerformanceSnapshotRow[]> {
  try {
    const where: Prisma.OpportunitySnapshotWhereInput = {};
    if (filter?.underlyingSymbol) where.underlyingSymbol = filter.underlyingSymbol;
    if (filter?.strategy) where.strategy = filter.strategy;
    if (filter?.from || filter?.to) {
      where.generatedAt = {};
      if (filter.from) where.generatedAt.gte = filter.from;
      if (filter.to) where.generatedAt.lte = filter.to;
    }

    return await prisma.opportunitySnapshot.findMany({
      where,
      select: PERFORMANCE_SNAPSHOT_SELECT,
      orderBy: { generatedAt: "asc" },
    });
  } catch (error) {
    logger.error({ error }, "Failed to fetch all snapshots for analytics");
    throw new DatabaseError("Failed to aggregate performance data");
  }
}

/** The columns signal history reads - no heavy JSON (legs, score breakdown), so a month's window stays small. */
export const HISTORY_SNAPSHOT_SELECT = {
  id: true,
  underlyingSymbol: true,
  strategy: true,
  status: true,
  score: true,
  predictionKey: true,
  version: true,
  generatedAt: true,
  lastValidatedAt: true,
  invalidatedAt: true,
  invalidationReason: true,
  expiry: true,
  netPremium: true,
  maxLoss: true,
  maxProfit: true,
  probabilityOfProfit: true,
  outcomeStatus: true,
  realizedPnl: true,
  maxFavourableExcursion: true,
  maxAdverseExcursion: true,
  closedAt: true,
} satisfies Prisma.OpportunitySnapshotSelect;

export type HistorySnapshotRow = Prisma.OpportunitySnapshotGetPayload<{ select: typeof HISTORY_SNAPSHOT_SELECT }> & {
  timeframeFits?: Prisma.JsonValue;
  expectedNetEdge?: number | null;
  /** The setup as detected - read only for a page of rows (PAST_DETAIL_SELECT), never for a whole window. */
  legs?: Prisma.JsonValue;
  breakevens?: Prisma.JsonValue;
  riskRewardRatio?: number | null;
  spotPriceAtGeneration?: Prisma.Decimal | number | null;
  regimeCondition?: string;
  regimeSentiment?: string;
  eventName?: string | null;
};

/** The heavier detail columns the Past tab shows per row - fine for 25 rows, never read for a whole window. */
const PAST_DETAIL_SELECT = {
  legs: true,
  breakevens: true,
  riskRewardRatio: true,
  spotPriceAtGeneration: true,
  regimeCondition: true,
  regimeSentiment: true,
  eventName: true,
} satisfies Prisma.OpportunitySnapshotSelect;

/**
 * Most rows one history read loads. A month is ~20k setups (one radar scan saves dozens at the same instant), so this
 * leaves room; a read that hits it is reported as partial instead of silently losing its oldest days.
 */
export const HISTORY_ROW_CAP = 60_000;
/** Rows per database round trip when reading history - small enough that parsing one never freezes the server. */
export const HISTORY_READ_BATCH = 5_000;

/**
 * Signals generated since `from`, newest first, capped - legacy rows repeat one setup every few seconds, so callers
 * dedupe. `withFits`: also read timeframeFits - off while that migration isn't applied, so history keeps working.
 * Ordered by id within one instant too, so every read lists a scan's setups the same way (stable pages).
 */
export async function findSignalHistory(from: Date, take = HISTORY_ROW_CAP, withFits = false, batchSize = HISTORY_READ_BATCH): Promise<HistorySnapshotRow[]> {
  try {
    // Columns from later migrations are read only once the schema check says they exist.
    const select = withFits ? { ...HISTORY_SNAPSHOT_SELECT, timeframeFits: true, expectedNetEdge: true } : HISTORY_SNAPSHOT_SELECT;
    // Read in batches, yielding between them: one 60k-row result is parsed in a single block (seconds on a small VPS),
    // freezing every request, price tick and websocket ping until it's done.
    const rows: HistorySnapshotRow[] = [];
    while (rows.length < take) {
      const last = rows[rows.length - 1];
      const want = Math.min(batchSize, take - rows.length);
      const batch = await prisma.opportunitySnapshot.findMany({
        where: { generatedAt: { gte: from } },
        select,
        orderBy: [{ generatedAt: "desc" }, { id: "desc" }],
        take: want,
        // Continue right after the last row read - the same order as one big read, so nothing is skipped or repeated.
        ...(last ? { cursor: { id: last.id }, skip: 1 } : {}),
      });
      for (const row of batch) rows.push(row);
      if (batch.length < want) break;
      await yieldToEventLoop();
    }
    return rows;
  } catch (error) {
    logger.error({ error }, "Failed to fetch signal history");
    throw new DatabaseError("Failed to fetch signal history");
  }
}

export type PastCategoryKey = "COMPLETED" | "EXPIRED" | "INVALIDATED" | "REPLACED" | "NO_LONGER_SUITABLE";

export interface PastPageQuery {
  /** First-seen window: [from, to). */
  from: Date;
  to: Date | null;
  /** "Ended" and "reached expiry" are judged at this instant. */
  now: Date;
  /** Only these underlyings / never these (the viewer's stocks and markets). */
  symbols?: string[];
  excludeSymbols?: string[];
  /** Only these strategies (the viewer's risk ceiling). */
  strategies?: string[];
  /** Model-fit floor (the viewer's minimum). */
  minScore?: number;
  category?: PastCategoryKey;
  /** Search: a stock prefix ("tc"), or strategies already matched by name ("bull call"). */
  search?: string;
  searchStrategies?: string[];
  /** Narrow to these stocks / this strategy (the Past tab's dropdowns) - within the scope above, which the counts keep. */
  only?: string[];
  strategy?: string;
  sort: "NEWEST" | "OLDEST" | "SYMBOL";
  skip: number;
  take: number;
  withFits: boolean;
}

const REPLACED_REASON: Prisma.OpportunitySnapshotWhereInput = { invalidationReason: { startsWith: "Strikes re-selected" } };
const INVALIDATED_REASON: Prisma.OpportunitySnapshotWhereInput = { invalidationReason: { startsWith: "Invalidation level hit" } };
/** "The reason isn't X" - spelled out so a missing reason counts (SQL's NOT LIKE drops NULLs). */
const reasonIsNot = (reason: Prisma.OpportunitySnapshotWhereInput): Prisma.OpportunitySnapshotWhereInput => ({ OR: [{ invalidationReason: null }, { NOT: reason }] });
const SETTLED: OutcomeStatus[] = ["WIN", "LOSS", "EXPIRED"];

/**
 * Why a setup ended, as SQL - the same rules as signalHistory.pastCategory (reason prefix, then expiry, else "no longer
 * suitable"), so the database can count and page each category without loading the window.
 */
export function pastCategoryWhere(category: PastCategoryKey, now: Date): Prisma.OpportunitySnapshotWhereInput {
  const notReplacedOrInvalidated = [reasonIsNot(REPLACED_REASON), reasonIsNot(INVALIDATED_REASON)];
  const reachedExpiry: Prisma.OpportunitySnapshotWhereInput = { OR: [{ status: "EXPIRED" }, { invalidationReason: "Reached expiry" }, { invalidationReason: null, expiry: { lte: now } }] };
  switch (category) {
    case "REPLACED":
      return REPLACED_REASON;
    case "INVALIDATED":
      return { AND: [reasonIsNot(REPLACED_REASON), INVALIDATED_REASON] };
    case "COMPLETED":
      return { AND: [...notReplacedOrInvalidated, reachedExpiry, { outcomeStatus: { in: SETTLED } }] };
    case "EXPIRED":
      return { AND: [...notReplacedOrInvalidated, reachedExpiry, { outcomeStatus: { notIn: SETTLED } }] };
    case "NO_LONGER_SUITABLE":
      return {
        AND: [
          ...notReplacedOrInvalidated,
          { status: { not: "EXPIRED" } },
          { OR: [{ invalidationReason: null, expiry: { gt: now } }, { invalidationReason: { not: "Reached expiry" } }] },
        ],
      };
  }
}

/** A setup that has left the radar by `now` - the same rule as signalHistory's `ended`. */
export function pastEndedWhere(now: Date): Prisma.OpportunitySnapshotWhereInput {
  return { OR: [{ invalidatedAt: { not: null } }, { status: { in: ["INVALIDATED", "EXPIRED"] } }, { expiry: { lte: now } }] };
}

/**
 * Search, kept cheap on a small VPS: the stock by prefix (symbols are stored upper-case, so this is an index-friendly
 * LIKE 'TC%'), or an exact list of strategies the caller matched by name - never a substring scan over text.
 */
export function searchWhere(search: string, strategies: string[] = []): Prisma.OpportunitySnapshotWhereInput {
  return {
    OR: [{ underlyingSymbol: { startsWith: search.trim().toUpperCase() } }, ...(strategies.length ? [{ strategy: { in: strategies } }] : [])],
  };
}

const PAST_CATEGORIES: PastCategoryKey[] = ["COMPLETED", "EXPIRED", "INVALIDATED", "REPLACED", "NO_LONGER_SUITABLE"];
const PAST_ORDER: Record<PastPageQuery["sort"], Prisma.OpportunitySnapshotOrderByWithRelationInput[]> = {
  // The id breaks ties within one scan (dozens of setups share an instant), so pages never repeat or skip a row.
  NEWEST: [{ generatedAt: "desc" }, { id: "desc" }],
  OLDEST: [{ generatedAt: "asc" }, { id: "asc" }],
  SYMBOL: [{ underlyingSymbol: "asc" }, { generatedAt: "desc" }, { id: "desc" }],
};

/**
 * One page of ended setups plus the counts the Past tab shows - all in the database (indexed by generatedAt), never the
 * whole window in memory. Lifecycle rows only (one row per setup version); older legacy rows go through findSignalHistory.
 */
export interface PastPage {
  rows: HistorySnapshotRow[];
  total: number;
  totalInWindow: number;
  categoryCounts: Record<PastCategoryKey, number>;
  /** Ended setups per stock / per strategy - for the dropdowns. Each ignores its own pick, so every option keeps its count. */
  symbolCounts: Record<string, number>;
  strategyCounts: Record<string, number>;
}

export async function findPastPage(query: PastPageQuery): Promise<PastPage> {
  const window: Prisma.OpportunitySnapshotWhereInput[] = [
    { predictionKey: { not: null } },
    { generatedAt: { gte: query.from, ...(query.to ? { lt: query.to } : {}) } },
    ...(query.symbols ? [{ underlyingSymbol: { in: query.symbols } }] : []),
    ...(query.excludeSymbols?.length ? [{ underlyingSymbol: { notIn: query.excludeSymbols } }] : []),
    ...(query.strategies ? [{ strategy: { in: query.strategies } }] : []),
    ...(query.minScore ? [{ score: { gte: query.minScore } }] : []),
    ...(query.search ? [searchWhere(query.search, query.searchStrategies)] : []),
  ];
  const ended = pastEndedWhere(query.now);
  const onlyStocks: Prisma.OpportunitySnapshotWhereInput[] = query.only?.length ? [{ underlyingSymbol: { in: query.only } }] : [];
  const onlyStrategy: Prisma.OpportunitySnapshotWhereInput[] = query.strategy ? [{ strategy: query.strategy }] : [];
  const categoryFilter = query.category ? [pastCategoryWhere(query.category, query.now)] : [];
  const endedIn = (extra?: Prisma.OpportunitySnapshotWhereInput): Prisma.OpportunitySnapshotWhereInput => ({ AND: [...window, ended, ...onlyStocks, ...onlyStrategy, ...(extra ? [extra] : [])] });
  const tally = (rows: Array<{ _count: { _all: number } } & Record<string, unknown>>, key: string) => Object.fromEntries(rows.map((row) => [String(row[key]), row._count._all]));
  try {
    // Only the page's rows (LIMIT pageSize) read the detail columns; never timeframeFits (the Past tab doesn't show it).
    const select = { ...HISTORY_SNAPSHOT_SELECT, ...(query.withFits ? { expectedNetEdge: true } : {}), ...PAST_DETAIL_SELECT };
    // All in parallel - one round trip's worth of waiting, on the indexed generatedAt window.
    const [bySymbol, byStrategy, rows, totalInWindow, ...counts] = await Promise.all([
      prisma.opportunitySnapshot.groupBy({ by: ["underlyingSymbol"], where: { AND: [...window, ended, ...onlyStrategy, ...categoryFilter] }, _count: { _all: true } }),
      prisma.opportunitySnapshot.groupBy({ by: ["strategy"], where: { AND: [...window, ended, ...onlyStocks, ...categoryFilter] }, _count: { _all: true } }),
      prisma.opportunitySnapshot.findMany({
        where: endedIn(query.category ? pastCategoryWhere(query.category, query.now) : undefined),
        select,
        orderBy: PAST_ORDER[query.sort],
        skip: query.skip,
        take: query.take,
      }),
      prisma.opportunitySnapshot.count({ where: { AND: window } }),
      ...PAST_CATEGORIES.map((category) => prisma.opportunitySnapshot.count({ where: endedIn(pastCategoryWhere(category, query.now)) })),
    ]);
    const categoryCountsList = counts as number[];
    const categoryCounts = Object.fromEntries(PAST_CATEGORIES.map((category, i) => [category, categoryCountsList[i]])) as Record<PastCategoryKey, number>;
    const total = query.category ? categoryCounts[query.category] : categoryCountsList.reduce((sum, count) => sum + count, 0);
    return {
      rows: rows as unknown as HistorySnapshotRow[],
      total,
      totalInWindow: totalInWindow as number,
      categoryCounts,
      symbolCounts: tally(bySymbol as never, "underlyingSymbol"),
      strategyCounts: tally(byStrategy as never, "strategy"),
    };
  } catch (error) {
    logger.error({ error }, "Failed to fetch past opportunities");
    throw new DatabaseError("Failed to fetch past opportunities");
  }
}
