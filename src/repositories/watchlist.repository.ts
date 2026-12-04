import { Prisma, type WatchlistItem } from "@prisma/client";
import { prisma } from "../config/database.js";

export async function listForUser(userId: string): Promise<WatchlistItem[]> {
  return prisma.watchlistItem.findMany({ where: { userId }, orderBy: { createdAt: "desc" } });
}

/** Idempotent: adding something already watched returns the existing row. */
export async function add(userId: string, underlyingSymbol: string, strategy: string, snapshot?: Prisma.InputJsonValue): Promise<WatchlistItem> {
  try {
    return await prisma.watchlistItem.create({ data: { userId, underlyingSymbol, strategy, snapshot } });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const existing = await prisma.watchlistItem.findFirst({ where: { userId, underlyingSymbol, strategy } });
      if (existing) return existing;
    }
    throw error;
  }
}

export async function removeForUser(userId: string, id: string): Promise<number> {
  const result = await prisma.watchlistItem.deleteMany({ where: { id, userId } });
  return result.count;
}

export async function countForUser(userId: string): Promise<number> {
  return prisma.watchlistItem.count({ where: { userId } });
}
