import type { Candle } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";
import type { NormalizedCandle } from "../integrations/upstox/upstox.mapper.js";

/**
 * Inserts new candles, silently skipping any that already exist for
 * (instrumentId, interval, timestamp) - the safe-to-run-more-than-once
 * duplicate protection the sync service relies on, done in one round trip
 * instead of one upsert per candle.
 */
export async function upsertMany(
  instrumentId: string,
  interval: string,
  candles: NormalizedCandle[]
): Promise<number> {
  if (candles.length === 0) {
    return 0;
  }

  try {
    const result = await prisma.candle.createMany({
      data: candles.map((candle) => ({
        instrumentId,
        interval,
        timestamp: candle.timestamp,
        open: candle.open,
        high: candle.high,
        low: candle.low,
        close: candle.close,
        volume: candle.volume,
        openInterest: candle.openInterest,
      })),
      skipDuplicates: true,
    });

    return result.count;
  } catch (error) {
    logger.error(
      { error, instrumentId, interval, count: candles.length },
      "Failed to save candles"
    );
    throw new DatabaseError("Failed to save candle data");
  }
}

export async function findLatestTimestamp(
  instrumentId: string,
  interval: string
): Promise<Date | null> {
  try {
    const latest = await prisma.candle.findFirst({
      where: { instrumentId, interval },
      orderBy: { timestamp: "desc" },
      select: { timestamp: true },
    });

    return latest?.timestamp ?? null;
  } catch (error) {
    logger.error({ error, instrumentId, interval }, "Failed to find latest candle timestamp");
    throw new DatabaseError("Failed to fetch candle data");
  }
}

/**
 * Candles are filtered at the database level (gte/lte on the
 * (instrumentId, interval, timestamp) unique index) - callers never load
 * the full multi-year history into memory just to slice a recent window.
 */
export async function findRange(
  instrumentId: string,
  interval: string,
  from: Date,
  to: Date
): Promise<Candle[]> {
  try {
    return await prisma.candle.findMany({
      where: { instrumentId, interval, timestamp: { gte: from, lte: to } },
      orderBy: { timestamp: "asc" },
    });
  } catch (error) {
    logger.error({ error, instrumentId, interval, from, to }, "Failed to fetch candles");
    throw new DatabaseError("Failed to fetch candle data");
  }
}

/** Every (instrumentId, interval) pair that already has at least one stored candle - what the periodic incremental-only job re-syncs. */
export async function findDistinctSyncedPairs(): Promise<
  Array<{ instrumentId: string; interval: string }>
> {
  try {
    return await prisma.candle.findMany({
      distinct: ["instrumentId", "interval"],
      select: { instrumentId: true, interval: true },
    });
  } catch (error) {
    logger.error({ error }, "Failed to list synced candle instrument/interval pairs");
    throw new DatabaseError("Failed to fetch candle sync state");
  }
}

export interface CandleCoverage {
  instrumentId: string;
  interval: string;
  candleCount: number;
  earliest: Date;
  latest: Date;
}

/**
 * How much history is actually stored per instrument+interval - candle
 * count plus the earliest/latest timestamp on file. This is the "how much
 * historical data did we fetch" answer: `scripts/candleCoverage.ts` wraps
 * this for a readable CLI report.
 */
export async function getCoverageSummary(instrumentId?: string): Promise<CandleCoverage[]> {
  try {
    const rows = await prisma.candle.groupBy({
      by: ["instrumentId", "interval"],
      where: instrumentId ? { instrumentId } : undefined,
      _count: { _all: true },
      _min: { timestamp: true },
      _max: { timestamp: true },
    });

    return rows.map((row) => ({
      instrumentId: row.instrumentId,
      interval: row.interval,
      candleCount: row._count._all,
      earliest: row._min.timestamp as Date,
      latest: row._max.timestamp as Date,
    }));
  } catch (error) {
    logger.error({ error, instrumentId }, "Failed to summarize candle coverage");
    throw new DatabaseError("Failed to fetch candle coverage summary");
  }
}

/** Index/equity symbols with any stored daily history, active or not - the backtest universe (survivorship). */
export async function findSymbolsWithDailyCandles(): Promise<Array<{ symbol: string; isActive: boolean }>> {
  try {
    const rows = await prisma.$queryRaw<Array<{ symbol: string; isActive: boolean }>>`
      SELECT DISTINCT i.symbol, i."isActive" FROM "Instrument" i
      WHERE i."instrumentType"::text IN ('INDEX', 'EQUITY') AND i.symbol <> 'INDIA VIX'
        AND EXISTS (SELECT 1 FROM "Candle" c WHERE c."instrumentId" = i.id AND c.interval::text = 'day')`;
    return rows;
  } catch (error) {
    logger.error({ error }, "Failed to list symbols with daily candles");
    throw new DatabaseError("Failed to list symbols with daily candles");
  }
}

/** How many candles of one instrument/interval fall in [from, to] - what the radar can actually read. */
/** First and last stored candle of one instrument + interval (nulls when none). */
export async function storedRange(instrumentId: string, interval: string): Promise<{ first: Date | null; last: Date | null; count: number }> {
  try {
    const agg = await prisma.candle.aggregate({ where: { instrumentId, interval }, _min: { timestamp: true }, _max: { timestamp: true }, _count: { _all: true } });
    return { first: agg._min.timestamp ?? null, last: agg._max.timestamp ?? null, count: agg._count._all };
  } catch (error) {
    logger.error({ error, instrumentId, interval }, "Failed to read stored candle range");
    throw new DatabaseError("Failed to read stored candle range");
  }
}

export async function countInRange(instrumentId: string, interval: string, from: Date, to: Date): Promise<number> {
  try {
    return await prisma.candle.count({ where: { instrumentId, interval, timestamp: { gte: from, lte: to } } });
  } catch (error) {
    logger.error({ error, instrumentId, interval }, "Failed to count candles");
    throw new DatabaseError("Failed to count candle data");
  }
}
