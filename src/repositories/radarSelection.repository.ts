import type { RadarStockSelection } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";

/** The user's own radar selection row, or null before they first save one. Always keyed by the caller's user id. */
export async function findByUser(userId: string): Promise<RadarStockSelection | null> {
  try {
    return await prisma.radarStockSelection.findUnique({ where: { userId } });
  } catch (error) {
    logger.error({ error, userId }, "Failed to load radar stock selection");
    throw new DatabaseError("Failed to load radar stock selection");
  }
}

export async function upsert(userId: string, data: { mode: "ALL" | "CUSTOM"; instrumentKeys: string[] }): Promise<RadarStockSelection> {
  try {
    return await prisma.radarStockSelection.upsert({ where: { userId }, create: { userId, ...data }, update: data });
  } catch (error) {
    logger.error({ error, userId }, "Failed to save radar stock selection");
    throw new DatabaseError("Failed to save radar stock selection");
  }
}
