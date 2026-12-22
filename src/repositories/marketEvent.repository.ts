import type { MarketEvent } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";
import type { CreateMarketEventInput, EventRiskLevel, MarketEventCategory } from "../models/marketEvent.model.js";

/** Manually-seeded event windows (see scripts/seedMarketEvents.ts) whose [startDate, endDate] overlaps the given range - used by scoring.service.ts to penalize an opportunity whose expiry falls inside a known high-risk window. */
export async function findOverlapping(from: Date, to: Date): Promise<MarketEvent[]> {
  try {
    return await prisma.marketEvent.findMany({
      where: { startDate: { lte: to }, endDate: { gte: from } },
      orderBy: { startDate: "asc" },
    });
  } catch (error) {
    logger.error({ error, from, to }, "Failed to find overlapping market events");
    throw new DatabaseError("Failed to fetch market events");
  }
}

/** All events whose window starts within the next `days`, oldest-first - the Calendar page's data source. */
export async function findUpcoming(days: number): Promise<MarketEvent[]> {
  try {
    const from = new Date();
    const to = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

    return await prisma.marketEvent.findMany({
      where: { endDate: { gte: from }, startDate: { lte: to } },
      orderBy: { startDate: "asc" },
    });
  } catch (error) {
    logger.error({ error, days }, "Failed to find upcoming market events");
    throw new DatabaseError("Failed to fetch market events");
  }
}

export async function create(data: CreateMarketEventInput): Promise<MarketEvent> {
  try {
    return await prisma.marketEvent.create({
      data: {
        name: data.name,
        category: data.category as MarketEventCategory,
        startDate: new Date(data.startDate),
        endDate: new Date(data.endDate),
        riskLevel: data.riskLevel as EventRiskLevel,
        marketsAffected: data.marketsAffected,
        description: data.description,
      },
    });
  } catch (error) {
    logger.error({ error, name: data.name }, "Failed to create market event");
    throw new DatabaseError("Failed to create market event");
  }
}

/** Idempotently imports a provider event without provider-specific schema columns. */
export async function upsertImported(data: CreateMarketEventInput): Promise<MarketEvent> {
  try {
    const startDate = new Date(data.startDate);
    const existing = await prisma.marketEvent.findFirst({ where: { name: data.name, startDate } });
    const values = {
      category: data.category as MarketEventCategory,
      startDate,
      endDate: new Date(data.endDate),
      riskLevel: data.riskLevel as EventRiskLevel,
      marketsAffected: data.marketsAffected,
      description: data.description,
    };
    return existing
      ? prisma.marketEvent.update({ where: { id: existing.id }, data: values })
      : prisma.marketEvent.create({ data: { name: data.name, ...values } });
  } catch (error) {
    logger.error({ error, name: data.name }, "Failed to import market event");
    throw new DatabaseError("Failed to import market event");
  }
}

/** Marks events written by the economic-calendar import (economicCalendar.service.ts mapCalendarEvent). */
export const IMPORTED_DESCRIPTION_PREFIX = "Automatically imported from the public economic calendar.";

/**
 * Removes imported events starting in [from, to] that the latest import no longer lists. Upserts key on name + start
 * time, so an event the calendar moves (US daylight saving ended 1 Nov 2026: ISM PMI 14:00 -> 15:00 UTC) left the old
 * row behind - still rated HIGH, it held every radar setup at WATCH. Manually created events are never touched.
 */
export async function deleteImportedMissing(from: Date, to: Date, keep: Array<{ name: string; startDate: string }>): Promise<number> {
  try {
    const kept = new Set(keep.map((item) => `${item.name}|${new Date(item.startDate).getTime()}`));
    const rows = await prisma.marketEvent.findMany({
      where: { startDate: { gte: from, lte: to }, description: { startsWith: IMPORTED_DESCRIPTION_PREFIX } },
      select: { id: true, name: true, startDate: true },
    });
    const stale = rows.filter((row) => !kept.has(`${row.name}|${row.startDate.getTime()}`)).map((row) => row.id);
    if (stale.length === 0) return 0;
    return (await prisma.marketEvent.deleteMany({ where: { id: { in: stale } } })).count;
  } catch (error) {
    logger.error({ error }, "Failed to remove stale imported market events");
    throw new DatabaseError("Failed to remove stale imported market events");
  }
}

/** Whether an imported event starting on or before `date` is stored - the economic calendar's history is already there. */
export async function hasImportedBefore(date: Date): Promise<boolean> {
  try {
    const row = await prisma.marketEvent.findFirst({
      where: { startDate: { lte: date }, description: { startsWith: IMPORTED_DESCRIPTION_PREFIX } },
      select: { id: true },
    });
    return row !== null;
  } catch (error) {
    logger.error({ error }, "Failed to check stored economic-calendar history");
    throw new DatabaseError("Failed to check stored market events");
  }
}

export async function deleteExamples(): Promise<number> {
  try {
    const result = await prisma.marketEvent.deleteMany({
      where: { OR: [{ name: { contains: "(example)" } }, { description: { contains: "Placeholder example" } }] },
    });
    return result.count;
  } catch (error) {
    logger.error({ error }, "Failed to remove placeholder market events");
    throw new DatabaseError("Failed to remove placeholder market events");
  }
}

/** Past events of one category (newest first) - the history an upcoming event's implied move is compared against (§22). */
/** Past occurrences of events with exactly this name (newest first) - what an upcoming release did to the market before. */
export async function findPastByName(name: string, before: Date, limit = 30): Promise<MarketEvent[]> {
  try {
    return await prisma.marketEvent.findMany({ where: { name, startDate: { lt: before } }, orderBy: { startDate: "desc" }, take: limit });
  } catch (error) {
    logger.error({ error, name }, "Failed to find past market events by name");
    throw new DatabaseError("Failed to fetch market events");
  }
}

export async function findPastByCategory(category: MarketEventCategory, before: Date, limit = 20): Promise<MarketEvent[]> {
  try {
    return await prisma.marketEvent.findMany({
      where: { category, startDate: { lt: before } },
      orderBy: { startDate: "desc" },
      take: limit,
    });
  } catch (error) {
    logger.error({ error, category }, "Failed to find past market events");
    throw new DatabaseError("Failed to fetch market events");
  }
}
