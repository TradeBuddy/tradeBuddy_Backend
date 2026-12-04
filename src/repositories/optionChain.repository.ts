import type { Instrument, MarketSnapshot } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";
import * as marketSnapshotRepository from "./marketSnapshot.repository.js";

export async function findOptionInstruments(
  underlyingSymbol: string,
  expiry: Date
): Promise<Instrument[]> {
  // `expiry` is a date-only value from the caller (e.g. "2026-09-15"), but
  // NSE contracts expire at end-of-day (stored as e.g.
  // "2026-09-15T18:29:59.000Z" - market close in UTC), so an exact
  // timestamp match would never hit. Match the whole calendar day instead.
  const startOfDay = new Date(
    Date.UTC(expiry.getUTCFullYear(), expiry.getUTCMonth(), expiry.getUTCDate())
  );
  const startOfNextDay = new Date(startOfDay);
  startOfNextDay.setUTCDate(startOfNextDay.getUTCDate() + 1);

  try {
    return await prisma.instrument.findMany({
      where: {
        instrumentType: "OPTION",
        underlyingSymbol,
        expiry: { gte: startOfDay, lt: startOfNextDay },
        isActive: true,
      },
      orderBy: { strike: "asc" },
    });
  } catch (error) {
    logger.error({ error, underlyingSymbol, expiry }, "Failed to find option instruments");
    throw new DatabaseError("Failed to fetch option chain instruments");
  }
}

/** Distinct upcoming expiry dates for an underlying, so callers don't have to guess a valid one. */
export async function findExpiries(underlyingSymbol: string): Promise<Date[]> {
  const startOfToday = new Date();
  startOfToday.setUTCHours(0, 0, 0, 0);

  try {
    const rows = await prisma.instrument.findMany({
      where: {
        instrumentType: "OPTION",
        underlyingSymbol,
        isActive: true,
        expiry: { gte: startOfToday },
      },
      select: { expiry: true },
      distinct: ["expiry"],
      orderBy: { expiry: "asc" },
    });

    return rows.map((row) => row.expiry as Date);
  } catch (error) {
    logger.error({ error, underlyingSymbol }, "Failed to find option expiries");
    throw new DatabaseError("Failed to fetch option chain expiries");
  }
}

/** Latest persisted snapshot per instrument, used as a fallback when no live in-memory tick exists yet. */
export async function findLatestSnapshotsByInstrumentIds(
  instrumentIds: string[]
): Promise<Map<string, MarketSnapshot>> {
  if (instrumentIds.length === 0) {
    return new Map();
  }

  try {
    // Shared with /market: an index-friendly "latest row per instrument" lookup.
    // (Prisma's `distinct` runs in memory and loaded every snapshot of every leg.)
    return await marketSnapshotRepository.findLatestByInstrumentIds(instrumentIds);
  } catch (error) {
    logger.error({ error, count: instrumentIds.length }, "Failed to fetch latest snapshots");
    throw new DatabaseError("Failed to fetch option chain market data");
  }
}
