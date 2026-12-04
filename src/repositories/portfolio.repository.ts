import type { Position, PositionSide } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";

export interface PositionUpsertInput {
  userId: string;
  instrumentId: string;
  side: PositionSide;
  quantity: number;
  avgPrice: number;
  ltp: number | null;
  pnl: number | null;
  product: string;
}

/**
 * Persists a local cache of the user's latest known positions (synced from
 * Upstox). Holdings, orders and funds are not persisted - Upstox remains the
 * source of truth for those and they are fetched live via the Upstox service.
 */
export async function findPositionsByUserId(userId: string): Promise<Position[]> {
  try {
    return await prisma.position.findMany({
      where: { userId },
      include: { instrument: true },
    });
  } catch (error) {
    logger.error({ error, userId }, "Failed to find positions");
    throw new DatabaseError("Failed to fetch positions");
  }
}

export async function syncPositions(userId: string, positions: PositionUpsertInput[]): Promise<void> {
  try {
    await prisma.$transaction([
      prisma.position.deleteMany({ where: { userId } }),
      ...positions.map((position) =>
        prisma.position.create({
          data: { ...position, syncedAt: new Date() },
        })
      ),
    ]);
  } catch (error) {
    logger.error({ error, userId, count: positions.length }, "Failed to sync positions");
    throw new DatabaseError("Failed to save positions");
  }
}
