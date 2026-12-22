import { Prisma, type Candle } from "@prisma/client";
import { prisma } from "../config/database.js";
import { candleFinalAt } from "../constants/candleIntervals.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";
import type { NormalizedCandle } from "../integrations/upstox/upstox.mapper.js";

/**
 * Brings stored candles that were saved while still forming up to the values given here. Rows last written after their
 * candle was final are never touched: Upstox restates old prices after a split or bonus, and rewriting only the
 * refetched part of a series would mix two price bases. Returns how many rows changed.
 */
async function correctFormingCandles(instrumentId: string, interval: string, candles: NormalizedCandle[]): Promise<number> {
  // One JSON parameter, not number arrays: Prisma types an array by its first element, so prices like [100, 100.5] are
  // rejected. Times go in as epoch milliseconds: a Date parameter would be compared in the session time zone (see
  // marketSnapshot.repository.ts).
  const rows = candles.map((c) => ({
    ts: c.timestamp.getTime(), final_at: candleFinalAt(interval, c.timestamp).getTime(),
    open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume, oi: c.openInterest,
  }));
  const incoming = (list: typeof rows) => Prisma.sql`(
      SELECT to_timestamp(ts / 1000.0) AT TIME ZONE 'UTC' AS ts, to_timestamp(final_at / 1000.0) AT TIME ZONE 'UTC' AS final_at,
        open, high, low, close, volume::bigint AS volume, oi::bigint AS oi
      FROM jsonb_to_recordset(${JSON.stringify(list)}::jsonb) AS t(
        ts float8, final_at float8, open numeric(12,2), high numeric(12,2), low numeric(12,2), close numeric(12,2), volume numeric, oi numeric)
    ) v`;
  // The time range is written out as literals: without it TimescaleDB unpacks every compressed chunk of this instrument.
  const literal = (ms: number) => Prisma.raw(`TIMESTAMP '${new Date(ms).toISOString().slice(0, 23).replace("T", " ")}'`);
  const match = (list: typeof rows) => {
    const times = list.map((row) => row.ts);
    return Prisma.sql`c."instrumentId" = ${instrumentId} AND c.interval = ${interval} AND c.timestamp = v.ts
      AND c.timestamp >= ${literal(times.reduce((x, y) => Math.min(x, y)))} AND c.timestamp <= ${literal(times.reduce((x, y) => Math.max(x, y)))}
      AND c."updatedAt" < v.final_at
      -- A final candle is rewritten once even when nothing changed, so its "updatedAt" shows it was confirmed after the close.
      AND (to_timestamp(${String(Date.now())}::float8 / 1000.0) AT TIME ZONE 'UTC' >= v.final_at
        OR (c.open, c.high, c.low, c.close, c.volume, c."openInterest") IS DISTINCT FROM (v.open, v.high, v.low, v.close, v.volume, v.oi))`;
  };
  // Looked up first (reading does not unpack anything): most saves have nothing to correct.
  const found = await prisma.$queryRaw<Array<{ ts: number }>>`
    SELECT (extract(epoch FROM v.ts) * 1000)::float8 AS ts FROM "Candle" c, ${incoming(rows)} WHERE ${match(rows)}`;
  if (!found.length) return 0;
  const wanted = new Set(found.map((row) => Number(row.ts)));
  const stale = rows.filter((row) => wanted.has(row.ts));
  return prisma.$executeRaw`
    UPDATE "Candle" c
    SET open = v.open, high = v.high, low = v.low, close = v.close, volume = v.volume, "openInterest" = v.oi,
        "updatedAt" = (now() AT TIME ZONE 'UTC')
    FROM ${incoming(stale)}
    WHERE ${match(stale)}`;
}

/**
 * Stores candles, safe to run more than once: new ones are inserted, ones already stored are left alone - except a
 * candle that was saved while still forming, which is corrected (a running bar is stored on every sync, and its final
 * values only arrive on a later one). Returns how many rows were inserted or corrected.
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

    // Everything was new: nothing stored earlier to correct.
    if (result.count === candles.length) return result.count;
    return result.count + (await correctFormingCandles(instrumentId, interval, candles));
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

/**
 * How far back findDistinctSyncedPairs looks. The periodic sync touches every pair it owns each trading day, so a live
 * pair always has a candle well inside this window (the longest market closure is a few days; a monthly candle is at
 * most ~31 days old). A pair silent for longer is dead - ensureRequiredHistory still backfills every pair the
 * analysis needs.
 */
export const SYNCED_PAIR_WINDOW_DAYS = 60;

/**
 * Every (instrumentId, interval) pair with a stored candle in the last SYNCED_PAIR_WINDOW_DAYS - what the periodic
 * incremental-only job re-syncs. The time filter lets TimescaleDB read only the newest chunks: a GROUP BY over the whole
 * table read all ~55M candles every 15 minutes, 13+ minutes on the 1-vCPU server (22 Dec 2026), and kept running in
 * PostgreSQL after each restart. Same 574 tracked pairs as the full scan on the 21 Dec local copy, 0.45 s vs 5.8 s.
 */
export async function findDistinctSyncedPairs(now = new Date()): Promise<
  Array<{ instrumentId: string; interval: string }>
> {
  try {
    const since = new Date(now.getTime() - SYNCED_PAIR_WINDOW_DAYS * 86_400_000);
    const rows = await prisma.candle.groupBy({ by: ["instrumentId", "interval"], where: { timestamp: { gte: since } } });
    return rows.map(({ instrumentId, interval }) => ({ instrumentId, interval }));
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
