import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";

export async function upsert(underlyingSymbol: string, date: string, atmIv: number): Promise<void> {
  try {
    await prisma.dailyIv.upsert({
      where: { underlyingSymbol_date: { underlyingSymbol, date } },
      create: { underlyingSymbol, date, atmIv },
      update: { atmIv },
    });
  } catch (error) {
    logger.warn({ error, underlyingSymbol }, "Failed to record daily IV");
    throw new DatabaseError("Failed to record daily IV");
  }
}

/** Readings on or after `fromDate` (YYYY-MM-DD), oldest first. */
export async function findSince(underlyingSymbol: string, fromDate: string): Promise<Array<{ date: string; atmIv: number }>> {
  return prisma.dailyIv.findMany({ where: { underlyingSymbol, date: { gte: fromDate } }, orderBy: { date: "asc" }, select: { date: true, atmIv: true } });
}
