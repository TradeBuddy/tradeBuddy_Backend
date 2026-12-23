import { prisma } from "../../../config/database.js";

/**
 * Read-only access to the shared Instrument table (synced daily by instrumentSync.service). The Futures module never
 * writes instruments.
 */

export function findActiveFutures(fromDate: Date) {
  return prisma.instrument.findMany({
    where: { instrumentType: "FUTURE", isActive: true, expiry: { gte: fromDate } },
    orderBy: [{ underlyingSymbol: "asc" }, { expiry: "asc" }],
    select: { instrumentKey: true, symbol: true, underlyingSymbol: true, exchange: true, expiry: true, lotSize: true, tickSize: true },
  });
}

/** The spot instrument (index or stock) for each underlying symbol. */
export function findSpotInstruments(underlyings: string[]) {
  return prisma.instrument.findMany({
    where: { instrumentType: { in: ["INDEX", "EQUITY"] }, isActive: true, symbol: { in: underlyings } },
    select: { instrumentKey: true, symbol: true, instrumentType: true },
  });
}

/** Instrument ids for the given keys (candles are stored by instrument id). */
export function findIdsByKeys(keys: string[]) {
  return prisma.instrument.findMany({ where: { instrumentKey: { in: keys } }, select: { id: true, instrumentKey: true } });
}

/** Stored candles for one instrument and interval in [from, to], oldest first (read-only). */
export function findCandles(instrumentId: string, interval: string, from: Date, to: Date) {
  return prisma.candle.findMany({
    where: { instrumentId, interval, timestamp: { gte: from, lte: to } },
    orderBy: { timestamp: "asc" },
    select: { timestamp: true, open: true, high: true, low: true, close: true, volume: true, openInterest: true },
  });
}

/**
 * Session-aligned intraday bars (09:15 IST buckets of `minutes`, clipped at the session end) built in Postgres from the
 * stored 1-minute candles - the long history (1-minute candles reach back to 2022) for research replays. Same shape as
 * findCandles; open interest is not on spot candles.
 */
export async function aggregateMinuteCandles(instrumentId: string, minutes: number, from: Date, to: Date) {
  const step = minutes * 60;
  const rows = await prisma.$queryRaw<Array<{ timestamp: Date; open: unknown; high: unknown; low: unknown; close: unknown; volume: unknown }>>`
    WITH m AS (
      SELECT timestamp, open, high, low, close, volume,
             (timestamp + interval '5 hours 30 minutes')::date AS d,
             floor((extract(epoch FROM (timestamp + interval '5 hours 30 minutes')::time) - 33300) / ${step}) AS idx
      FROM "Candle"
      WHERE "instrumentId" = ${instrumentId} AND interval = '1minute' AND timestamp >= ${from} AND timestamp <= ${to}
    )
    SELECT (d + make_interval(secs => 33300 + idx * ${step})) - interval '5 hours 30 minutes' AS timestamp,
           (array_agg(open ORDER BY timestamp))[1] AS open, max(high) AS high, min(low) AS low,
           (array_agg(close ORDER BY timestamp DESC))[1] AS close, sum(volume) AS volume
    FROM m WHERE idx >= 0 AND idx * ${step} < 22500
    GROUP BY d, idx ORDER BY 1`;
  return rows.map((r) => ({ timestamp: r.timestamp, open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume, openInterest: null }));
}

/** Every stored 5-minute futures candle (with OI) of an underlying, all contracts, by expiry then time. */
export function findFuturesFiveMinute(underlying: string) {
  return prisma.$queryRaw<Array<{ expiry: Date; timestamp: Date; open: unknown; high: unknown; low: unknown; close: unknown; volume: unknown; oi: unknown }>>`
    SELECT i.expiry, c.timestamp, c.open, c.high, c.low, c.close, c.volume, c."openInterest" AS oi
    FROM "Candle" c JOIN "Instrument" i ON i.id = c."instrumentId"
    WHERE i."instrumentType" = 'FUTURE' AND i."underlyingSymbol" = ${underlying} AND c.interval = '5minute' AND i.expiry IS NOT NULL
    ORDER BY i.expiry, c.timestamp`;
}

/** HIGH-risk market events overlapping [from, to]. */
export function findHighImpactEvents(from: Date, to: Date) {
  return prisma.marketEvent.findMany({
    where: { riskLevel: "HIGH", startDate: { lte: to }, endDate: { gte: from } },
    select: { name: true, startDate: true, marketsAffected: true },
  });
}

/** The user's stated trading capital (for Futures position sizing). */
export function findUserCapital(userId: string) {
  return prisma.user.findUnique({ where: { id: userId }, select: { accountCapital: true, maxRiskPerTradePercent: true } });
}
