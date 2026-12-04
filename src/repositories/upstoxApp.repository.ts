import type { UpstoxApp } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";

export async function findByUserId(userId: string): Promise<UpstoxApp | null> {
  try {
    return await prisma.upstoxApp.findUnique({ where: { userId } });
  } catch (error) {
    logger.error({ error, userId }, "Failed to read Upstox app");
    throw new DatabaseError("Failed to read Upstox app");
  }
}

/** Users who registered this Upstox client_id - the token webhook only carries the client_id. */
export async function findUserIdsByApiKey(apiKey: string): Promise<string[]> {
  try {
    const rows = await prisma.upstoxApp.findMany({ where: { apiKey }, select: { userId: true } });
    return rows.map((row) => row.userId);
  } catch (error) {
    logger.error({ error }, "Failed to look up Upstox app by key");
    throw new DatabaseError("Failed to read Upstox app");
  }
}

export async function upsert(userId: string, data: { apiKey: string; apiSecretEnc: string }): Promise<UpstoxApp> {
  try {
    return await prisma.upstoxApp.upsert({ where: { userId }, create: { userId, ...data }, update: data });
  } catch (error) {
    logger.error({ error, userId }, "Failed to save Upstox app");
    throw new DatabaseError("Failed to save Upstox app");
  }
}

export async function remove(userId: string): Promise<void> {
  try {
    await prisma.upstoxApp.deleteMany({ where: { userId } });
  } catch (error) {
    logger.error({ error, userId }, "Failed to remove Upstox app");
    throw new DatabaseError("Failed to remove Upstox app");
  }
}
