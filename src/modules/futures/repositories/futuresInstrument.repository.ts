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

/** HIGH-risk market events overlapping [from, to]. */
export function findHighImpactEvents(from: Date, to: Date) {
  return prisma.marketEvent.findMany({
    where: { riskLevel: "HIGH", startDate: { lte: to }, endDate: { gte: from } },
    select: { name: true, startDate: true, marketsAffected: true },
  });
}

/** The user's stated trading capital (for Futures position sizing). */
export function findUserCapital(userId: string) {
  return prisma.user.findUnique({ where: { id: userId }, select: { accountCapital: true } });
}
