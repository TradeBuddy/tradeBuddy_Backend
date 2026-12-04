import type { Prisma, TradeAlert } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";

/**
 * Locked-trade alerts are per user. Every query and update filters by
 * userId, so one user can never read or change another user's alert even
 * with a guessed id.
 */

export async function listForUser(userId: string, options: { unreadOnly: boolean; since?: Date; skip: number; take: number }): Promise<{ items: TradeAlert[]; total: number }> {
  const where: Prisma.TradeAlertWhereInput = { userId };
  if (options.unreadOnly) Object.assign(where, { readAt: null, dismissedAt: null });
  if (options.since) where.createdAt = { gt: options.since };
  try {
    const [items, total] = await prisma.$transaction([prisma.tradeAlert.findMany({ where, orderBy: { createdAt: "desc" }, skip: options.skip, take: options.take, include: { trackedTrade: { select: { tradeState: true, lockKind: true } } } }), prisma.tradeAlert.count({ where })]);
    return { items, total };
  } catch (error) {
    logger.error({ error, userId }, "Failed to list trade alerts");
    throw new DatabaseError("Failed to load alerts");
  }
}

export async function unreadCount(userId: string): Promise<number> {
  return prisma.tradeAlert.count({ where: { userId, readAt: null, dismissedAt: null } });
}

/** Unread alerts that still call for an action: not cleared, and not one of `excludeRules` (the advisory reads). */
/** Open alerts that notify: a bought position's non-advisory ones, a watchlist setup's important ones (see alertDelivery). */
export async function unreadActionableCount(userId: string, advisoryRules: string[], ideaNotifyRules: string[]): Promise<number> {
  return prisma.tradeAlert.count({
    where: {
      userId,
      readAt: null,
      dismissedAt: null,
      resolvedAt: null,
      OR: [
        { trackedTrade: { tradeState: "ENTERED" }, rule: { notIn: advisoryRules } },
        { trackedTrade: { tradeState: { not: "ENTERED" } }, OR: [{ rule: { in: ideaNotifyRules } }, { severity: { in: ["HIGH", "CRITICAL"] } }] },
      ],
    },
  });
}

/** Returns how many rows changed - 0 means not found for this user. */
export async function updateForUser(userId: string, id: string, data: Prisma.TradeAlertUpdateManyMutationInput): Promise<number> {
  const result = await prisma.tradeAlert.updateMany({ where: { id, userId }, data });
  return result.count;
}

export async function findForUser(userId: string, id: string) {
  return prisma.tradeAlert.findFirst({ where: { id, userId }, include: { trackedTrade: { select: { tradeState: true, lockKind: true } } } });
}

export async function markAllRead(userId: string, now: Date): Promise<number> {
  const result = await prisma.tradeAlert.updateMany({ where: { userId, readAt: null }, data: { readAt: now } });
  return result.count;
}

export async function markDelivered(ids: string[], at: Date): Promise<void> {
  if (ids.length === 0) return;
  await prisma.tradeAlert.updateMany({ where: { id: { in: ids }, deliveredAt: null }, data: { deliveredAt: at } });
}
