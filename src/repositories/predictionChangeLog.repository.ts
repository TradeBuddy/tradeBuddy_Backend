import type { Prisma, PredictionChangeLog } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";

export interface ChangeLogInput {
  predictionKey: string;
  version: number;
  underlyingSymbol: string;
  strategy: string;
  fromStatus: string | null;
  toStatus: string;
  trigger: string;
  reasons: string[];
  changes: Record<string, unknown>;
  confidenceBefore: number | null;
  confidenceAfter: number | null;
}

export async function create(input: ChangeLogInput): Promise<void> {
  try {
    await prisma.predictionChangeLog.create({
      data: { ...input, reasons: input.reasons as Prisma.InputJsonValue, changes: input.changes as Prisma.InputJsonValue },
    });
  } catch (error) {
    logger.error({ error, key: input.predictionKey }, "Failed to write prediction change log");
    throw new DatabaseError("Failed to write prediction change log");
  }
}

/** Newest first - "what changed" history for one underlying (or all). */
export async function findRecent(underlyingSymbol: string | undefined, limit = 100): Promise<PredictionChangeLog[]> {
  try {
    return await prisma.predictionChangeLog.findMany({
      where: underlyingSymbol ? { underlyingSymbol } : undefined,
      orderBy: { createdAt: "desc" },
      take: limit,
    });
  } catch (error) {
    logger.error({ error, underlyingSymbol }, "Failed to read prediction change log");
    throw new DatabaseError("Failed to read prediction change log");
  }
}
