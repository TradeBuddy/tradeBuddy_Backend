import { Prisma, type TrackedTrade, type TradeAlert } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { ConflictError, DatabaseError } from "../utils/errors.js";

export const OPEN_STATUSES = ["ACTIVE", "STRENGTHENING", "WEAKENING", "EXIT", "INVALIDATED"];
/** Statuses the monitor no longer evaluates. */
export const FINAL_MONITOR_STATUSES = ["EXPIRED", "CLOSED", "ARCHIVED"];

export async function create(data: Prisma.TrackedTradeUncheckedCreateInput): Promise<TrackedTrade> {
  try {
    return await prisma.trackedTrade.create({ data });
  } catch (error) {
    logger.error({ error }, "Failed to create tracked trade");
    throw new DatabaseError("Failed to save tracked trade");
  }
}

/**
 * Creates a lock and its first history entry in one transaction. The unique
 * activeLockKey turns a duplicate (double click, two tabs, retry) into a
 * clean 409 instead of a second row.
 */
export async function createLocked(data: Prisma.TrackedTradeUncheckedCreateInput, event: Omit<Prisma.TradeEventUncheckedCreateInput, "trackedTradeId">): Promise<TrackedTrade> {
  try {
    return await prisma.$transaction(async (tx) => {
      const trade = await tx.trackedTrade.create({ data });
      await tx.tradeEvent.create({ data: { ...event, trackedTradeId: trade.id } });
      return trade;
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new ConflictError("This exact setup is already locked and being monitored (ALREADY_LOCKED)");
    }
    logger.error({ error }, "Failed to create locked trade");
    throw new DatabaseError("Failed to save locked trade");
  }
}

/** Positions the user says they actually hold - locked ideas are excluded, so they never count as exposure. */
export async function findOpenByUser(userId: string): Promise<TrackedTrade[]> {
  try {
    return await prisma.trackedTrade.findMany({ where: { userId, tradeState: "ENTERED", status: { in: OPEN_STATUSES } }, orderBy: { openedAt: "desc" } });
  } catch (error) {
    logger.error({ error, userId }, "Failed to load tracked trades");
    throw new DatabaseError("Failed to load tracked trades");
  }
}

/** Entered trades opened today (IST), including closed ones - ensures daily max-loss budget counts closed trades too. */
export async function findTodayEnteredByUser(userId: string, now = Date.now()): Promise<TrackedTrade[]> {
  try {
    const istDayStart = new Date(new Date(now + 19_800_000).toISOString().slice(0, 10) + "T00:00:00+05:30");
    return await prisma.trackedTrade.findMany({
      where: {
        userId,
        tradeState: "ENTERED",
        OR: [{ status: { in: OPEN_STATUSES } }, { openedAt: { gte: istDayStart } }],
      },
      orderBy: { openedAt: "desc" },
    });
  } catch (error) {
    logger.error({ error, userId }, "Failed to load today entered trades");
    throw new DatabaseError("Failed to load tracked trades");
  }
}

export async function findByUser(userId: string, limit = 100): Promise<TrackedTrade[]> {
  try {
    return await prisma.trackedTrade.findMany({ where: { userId }, orderBy: { openedAt: "desc" }, take: limit });
  } catch (error) {
    logger.error({ error, userId }, "Failed to load tracked trades");
    throw new DatabaseError("Failed to load tracked trades");
  }
}

export async function countActiveLocks(userId: string): Promise<number> {
  return prisma.trackedTrade.count({ where: { userId, activeLockKey: { not: null } } });
}

/** The live lock with this exact structure key, if one exists - used to point a duplicate lock at the trade it would duplicate. */
export async function findByActiveLockKey(activeLockKey: string): Promise<TrackedTrade | null> {
  return prisma.trackedTrade.findUnique({ where: { activeLockKey } });
}

/** Everything the shared monitor pass should evaluate (paused ones too - expiry still applies to them). */
export async function findMonitorable(): Promise<TrackedTrade[]> {
  try {
    return await prisma.trackedTrade.findMany({ where: { archivedAt: null, tradeState: { in: ["IDEA", "ENTERED"] }, monitorStatus: { notIn: FINAL_MONITOR_STATUSES } } });
  } catch (error) {
    logger.error({ error }, "Failed to load monitorable trades");
    throw new DatabaseError("Failed to load tracked trades");
  }
}

/** The monitorable trades among `ids` - the monitor's fast lane. */
export async function findMonitorableByIds(ids: string[]): Promise<TrackedTrade[]> {
  if (ids.length === 0) return [];
  try {
    return await prisma.trackedTrade.findMany({ where: { id: { in: ids }, archivedAt: null, tradeState: { in: ["IDEA", "ENTERED"] }, monitorStatus: { notIn: FINAL_MONITOR_STATUSES } } });
  } catch (error) {
    logger.error({ error }, "Failed to load monitorable trades");
    throw new DatabaseError("Failed to load tracked trades");
  }
}

/** Positions fully closed since `since` for these users - their exits count towards today's realised P&L. */
export async function findClosedSince(since: Date, userIds: string[]): Promise<TrackedTrade[]> {
  if (userIds.length === 0) return [];
  try {
    return await prisma.trackedTrade.findMany({ where: { userId: { in: userIds }, tradeState: "EXITED", closedAt: { gte: since } } });
  } catch (error) {
    logger.error({ error }, "Failed to load trades closed today");
    throw new DatabaseError("Failed to load tracked trades");
  }
}

/**
 * Closed entered positions since `since`, minimal fields - circuit-breaker statistics (V2.3 AP-07). `sources` filters
 * sourceStrategy (all users); `userId` limits to one account. Throws on DB failure (callers fail closed).
 */
export async function findClosedForBreakers(where: { since: Date; userId?: string; sources?: string[] }): Promise<Array<Pick<TrackedTrade, "id" | "userId" | "underlyingSymbol" | "strategy" | "sourceStrategy" | "closedAt" | "realizedPnl" | "chargesEstimate" | "openedAt">>> {
  return prisma.trackedTrade.findMany({
    where: { tradeState: "EXITED", closedAt: { gte: where.since }, ...(where.userId ? { userId: where.userId } : {}), ...(where.sources ? { sourceStrategy: { in: where.sources } } : {}) },
    select: { id: true, userId: true, underlyingSymbol: true, strategy: true, sourceStrategy: true, closedAt: true, realizedPnl: true, chargesEstimate: true, openedAt: true },
    orderBy: { closedAt: "asc" },
    take: 5000,
  });
}

/** @deprecated kept for older callers - same set as findMonitorable. */
export const findAllOpen = findMonitorable;

export async function findById(id: string): Promise<TrackedTrade | null> {
  return prisma.trackedTrade.findUnique({ where: { id } });
}

/** Ownership is part of the query, so another user's id simply isn't found. */
export async function findByIdForUser(id: string, userId: string): Promise<TrackedTrade | null> {
  return prisma.trackedTrade.findFirst({ where: { id, userId } });
}

export interface ListQuery {
  where: Prisma.TrackedTradeWhereInput;
  orderBy: Prisma.TrackedTradeOrderByWithRelationInput[];
  skip: number;
  take: number;
}

export async function listForUser(userId: string, query: ListQuery): Promise<{ items: TrackedTrade[]; total: number }> {
  try {
    const where = { ...query.where, userId };
    const [items, total] = await prisma.$transaction([prisma.trackedTrade.findMany({ where, orderBy: query.orderBy, skip: query.skip, take: query.take }), prisma.trackedTrade.count({ where })]);
    return { items, total };
  } catch (error) {
    logger.error({ error, userId }, "Failed to list locked trades");
    throw new DatabaseError("Failed to load locked trades");
  }
}

/** Alerts not yet acknowledged or dismissed, per trade - the service keeps the open, actionable ones for the badge and urgency sort. */
export async function pendingAlerts(userId: string, tradeIds: string[]): Promise<Array<{ trackedTradeId: string; severity: string; rule: string; resolvedAt: Date | null }>> {
  if (tradeIds.length === 0) return [];
  return prisma.tradeAlert.findMany({ where: { userId, trackedTradeId: { in: tradeIds }, acknowledgedAt: null, dismissedAt: null }, select: { trackedTradeId: true, severity: true, rule: true, resolvedAt: true } });
}

export async function update(id: string, data: Prisma.TrackedTradeUncheckedUpdateInput): Promise<TrackedTrade> {
  try {
    return await prisma.trackedTrade.update({ where: { id }, data });
  } catch (error) {
    logger.error({ error, id }, "Failed to update tracked trade");
    throw new DatabaseError("Failed to update tracked trade");
  }
}

/** History entries only (no change to the trade) - e.g. alert delivery records. */
export async function addEvents(events: Prisma.TradeEventUncheckedCreateInput[]): Promise<void> {
  if (!events.length) return;
  try {
    await prisma.tradeEvent.createMany({ data: events });
  } catch (error) {
    logger.error({ error, count: events.length }, "Failed to record trade events");
  }
}

/** A user action: the trade change and its history entry commit together. */
export async function updateWithEvent(id: string, data: Prisma.TrackedTradeUncheckedUpdateInput, event: Omit<Prisma.TradeEventUncheckedCreateInput, "trackedTradeId">): Promise<TrackedTrade> {
  try {
    return await prisma.$transaction(async (tx) => {
      const trade = await tx.trackedTrade.update({ where: { id }, data });
      await tx.tradeEvent.create({ data: { ...event, trackedTradeId: id } });
      return trade;
    });
  } catch (error) {
    logger.error({ error, id }, "Failed to update tracked trade");
    throw new DatabaseError("Failed to update tracked trade");
  }
}

/**
 * One monitor result: the trade row, its history entries and any new
 * alerts, atomically. Alert ids are deterministic, so ids that already
 * exist are skipped - the returned list is only the alerts this call
 * actually created (the ones to push).
 */
export async function applyMonitorResult(
  id: string,
  data: Prisma.TrackedTradeUncheckedUpdateInput,
  events: Array<Omit<Prisma.TradeEventUncheckedCreateInput, "trackedTradeId">>,
  alerts: Prisma.TradeAlertUncheckedCreateInput[],
  resolvedRules: string[] = [],
  now = new Date(),
  expectedUpdatedAt?: Date
): Promise<Array<TradeAlert & { trackedTrade: { tradeState: string; lockKind: string } }>> {
  return prisma.$transaction(async (tx) => {
    if (expectedUpdatedAt) {
      const updated = await tx.trackedTrade.updateMany({ where: { id, updatedAt: expectedUpdatedAt }, data });
      if (updated.count === 0) return []; // Position changed since evaluation; the next pass uses its new state.
    } else {
      await tx.trackedTrade.update({ where: { id }, data });
    }
    if (events.length) await tx.tradeEvent.createMany({ data: events.map((event) => ({ ...event, trackedTradeId: id })) });
    // A condition that cleared closes its open alert (the alert stays in history).
    if (resolvedRules.length) await tx.tradeAlert.updateMany({ where: { trackedTradeId: id, rule: { in: resolvedRules }, resolvedAt: null }, data: { resolvedAt: now } });
    if (alerts.length === 0) return [];
    const existing = new Set((await tx.tradeAlert.findMany({ where: { id: { in: alerts.map((a) => a.id) } }, select: { id: true } })).map((row) => row.id));
    const fresh = alerts.filter((alert) => !existing.has(alert.id));
    if (fresh.length) await tx.tradeAlert.createMany({ data: fresh, skipDuplicates: true });
    return fresh.length ? tx.tradeAlert.findMany({ where: { id: { in: fresh.map((a) => a.id) } }, include: ALERT_TRADE }) : [];
  });
}

/** Lets an alert say whether it is about an idea or a real position (and which kind of lock). */
export const ALERT_TRADE = { trackedTrade: { select: { tradeState: true, lockKind: true } } } as const;

export async function createAlerts(alerts: Prisma.TradeAlertUncheckedCreateInput[]): Promise<Array<TradeAlert & { trackedTrade?: { tradeState: string; lockKind: string } }>> {
  if (alerts.length === 0) return [];
  const existing = new Set((await prisma.tradeAlert.findMany({ where: { id: { in: alerts.map((a) => a.id) } }, select: { id: true } })).map((row) => row.id));
  const fresh = alerts.filter((alert) => !existing.has(alert.id));
  if (fresh.length === 0) return [];
  await prisma.tradeAlert.createMany({ data: fresh, skipDuplicates: true });
  return prisma.tradeAlert.findMany({ where: { id: { in: fresh.map((a) => a.id) } }, include: ALERT_TRADE });
}

export async function findEvents(tradeId: string, userId: string, skip: number, take: number) {
  const where = { trackedTradeId: tradeId, userId };
  const [items, total] = await prisma.$transaction([prisma.tradeEvent.findMany({ where, orderBy: { createdAt: "desc" }, skip, take }), prisma.tradeEvent.count({ where })]);
  return { items, total };
}

export async function findAlertsForTrade(tradeId: string, userId: string, take = 100) {
  return prisma.tradeAlert.findMany({ where: { trackedTradeId: tradeId, userId }, orderBy: { createdAt: "desc" }, take, include: ALERT_TRADE });
}

export async function findAllForOutcomes(userId: string) {
  return prisma.trackedTrade.findMany({ where: { userId }, orderBy: { openedAt: "desc" }, take: 500, include: { alerts: { where: { rule: "PROFIT_TARGET" }, orderBy: { createdAt: "asc" }, take: 1 } } });
}

/** Every trade a user bought (open or closed), for the day / period reports and their calendar - oldest first. */
export async function findTradesForReport(userId: string) {
  return prisma.trackedTrade.findMany({ where: { userId, tradeState: { in: ["ENTERED", "EXITED"] } }, orderBy: { openedAt: "asc" }, take: 20_000 });
}

/** One user's trade history entries of the given kinds, newest first. */
export async function findUserEvents(userId: string, kinds: string[], take = 100) {
  return prisma.tradeEvent.findMany({ where: { userId, kind: { in: kinds } }, orderBy: { createdAt: "desc" }, take });
}
