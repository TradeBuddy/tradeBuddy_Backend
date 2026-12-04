import type { Instrument, InstrumentType } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";

export async function findBySymbol(symbol: string): Promise<Instrument | null> {
  try {
    return await prisma.instrument.findFirst({
      where: { symbol, isActive: true },
    });
  } catch (error) {
    logger.error({ error, symbol }, "Failed to find instrument by symbol");
    throw new DatabaseError("Failed to fetch instrument");
  }
}

/**
 * Backtests only: the active instrument if there is one, else the most
 * recently updated inactive one - excluding delisted / dropped names from
 * a backtest is survivorship bias.
 */
export async function findBySymbolIncludingInactive(symbol: string): Promise<Instrument | null> {
  try {
    return await prisma.instrument.findFirst({
      where: { symbol, instrumentType: { in: ["INDEX", "EQUITY"] } },
      orderBy: [{ isActive: "desc" }, { updatedAt: "desc" }],
    });
  } catch (error) {
    logger.error({ error, symbol }, "Failed to find instrument by symbol (including inactive)");
    throw new DatabaseError("Failed to fetch instrument");
  }
}

export async function findById(id: string): Promise<Instrument | null> {
  try {
    return await prisma.instrument.findUnique({ where: { id } });
  } catch (error) {
    logger.error({ error, id }, "Failed to find instrument by id");
    throw new DatabaseError("Failed to fetch instrument");
  }
}

export async function findByIds(ids: string[]): Promise<Instrument[]> {
  try {
    return await prisma.instrument.findMany({ where: { id: { in: ids } } });
  } catch (error) {
    logger.error({ error, count: ids.length }, "Failed to find instruments by ids");
    throw new DatabaseError("Failed to fetch instruments");
  }
}

export async function findByInstrumentKey(instrumentKey: string): Promise<Instrument | null> {
  try {
    return await prisma.instrument.findUnique({ where: { instrumentKey } });
  } catch (error) {
    logger.error({ error, instrumentKey }, "Failed to find instrument by key");
    throw new DatabaseError("Failed to fetch instrument");
  }
}

export async function findByInstrumentKeys(instrumentKeys: string[]): Promise<Instrument[]> {
  try {
    return await prisma.instrument.findMany({
      where: { instrumentKey: { in: instrumentKeys } },
    });
  } catch (error) {
    logger.error({ error, count: instrumentKeys.length }, "Failed to find instruments by keys");
    throw new DatabaseError("Failed to fetch instruments");
  }
}

export async function search(params: {
  symbol?: string;
  underlyingSymbol?: string;
  instrumentType?: InstrumentType;
}): Promise<Instrument[]> {
  try {
    return await prisma.instrument.findMany({
      where: {
        isActive: true,
        ...(params.symbol && { symbol: { contains: params.symbol, mode: "insensitive" } }),
        ...(params.underlyingSymbol && { underlyingSymbol: params.underlyingSymbol }),
        ...(params.instrumentType && { instrumentType: params.instrumentType }),
      },
      take: 50,
      orderBy: { symbol: "asc" },
    });
  } catch (error) {
    logger.error({ error, params }, "Failed to search instruments");
    throw new DatabaseError("Failed to search instruments");
  }
}

/**
 * The core index instruments (NIFTY/BANKNIFTY/FINNIFTY/SENSEX/INDIA VIX -
 * identified by symbol === underlyingSymbol, since the seeded INDEX rows
 * also include NIFTY-family sub-indices that aren't tracked independently).
 */
async function findCoreIndices(): Promise<Instrument[]> {
  const indices = await prisma.instrument.findMany({ where: { isActive: true, instrumentType: "INDEX" } });
  return indices.filter((instrument) => instrument.symbol === instrument.underlyingSymbol);
}

/**
 * The bounded set of instruments the live feed subscribes to: the core
 * indices plus every tracked equity.
 */
export async function findTrackedUnderlyings(): Promise<Instrument[]> {
  try {
    const [coreIndices, equities] = await Promise.all([
      findCoreIndices(),
      prisma.instrument.findMany({ where: { isActive: true, instrumentType: "EQUITY" } }),
    ]);

    return [...coreIndices, ...equities];
  } catch (error) {
    logger.error({ error }, "Failed to find tracked underlyings");
    throw new DatabaseError("Failed to fetch tracked underlyings");
  }
}

/**
 * Whether any future or option contract (active or expired) has ever been
 * listed on this underlying - i.e. whether it can be traded through F&O at
 * all. INDIA VIX is tracked as data but has no contracts.
 */
export async function hasDerivatives(underlyingSymbol: string): Promise<boolean> {
  try {
    return (await prisma.instrument.count({ where: { underlyingSymbol, instrumentType: { in: ["FUTURE", "OPTION"] } } })) > 0;
  } catch (error) {
    logger.error({ error, underlyingSymbol }, "Failed to check derivatives for underlying");
    throw new DatabaseError("Failed to check derivatives");
  }
}

/**
 * Just the core indices, no equities - for consumers like the dashboard
 * summary that only need index-level data and shouldn't pay for querying
 * (and returning) every tracked stock.
 */
export async function findTrackedIndices(): Promise<Instrument[]> {
  try {
    return await findCoreIndices();
  } catch (error) {
    logger.error({ error }, "Failed to find tracked indices");
    throw new DatabaseError("Failed to fetch tracked indices");
  }
}

export async function upsertMany(
  instruments: Array<Omit<Instrument, "id" | "createdAt" | "updatedAt">>
): Promise<void> {
  try {
    await prisma.$transaction(
      instruments.map((instrument) =>
        prisma.instrument.upsert({
          where: { instrumentKey: instrument.instrumentKey },
          create: instrument,
          update: instrument,
        })
      )
    );
  } catch (error) {
    logger.error({ error, count: instruments.length }, "Failed to upsert instruments");
    throw new DatabaseError("Failed to save instruments");
  }
}

/** The nearest unexpired future of an underlying - the second price source for the spot cross-check (§3). */
export async function findNearestFuture(underlyingSymbol: string, from = new Date()): Promise<Instrument | null> {
  try {
    return await prisma.instrument.findFirst({
      where: { underlyingSymbol, instrumentType: "FUTURE", isActive: true, expiry: { gte: from } },
      orderBy: { expiry: "asc" },
    });
  } catch (error) {
    logger.error({ error, underlyingSymbol }, "Failed to find nearest future");
    throw new DatabaseError("Failed to fetch future");
  }
}
