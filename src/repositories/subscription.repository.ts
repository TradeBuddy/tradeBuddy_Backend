import { Prisma, type PrismaClient } from "@prisma/client";
import { prisma } from "../config/database.js";

/**
 * Every subscription table, behind one module. Functions take `db` - the client or a transaction - so a service can
 * run several writes atomically with `transaction(...)`.
 */
export type Db = PrismaClient | Prisma.TransactionClient;

export function transaction<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  return prisma.$transaction((tx) => fn(tx), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
export const client = (): Db => prisma;

// --- settings & plans ---------------------------------------------------------------------------------------

export async function getSettings(db: Db) {
  return db.subscriptionSettings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
}
export function updateSettings(db: Db, data: Prisma.SubscriptionSettingsUpdateInput) {
  return db.subscriptionSettings.update({ where: { id: 1 }, data });
}
export function listPlans(db: Db, activeOnly = false) {
  return db.subscriptionPlan.findMany({ where: activeOnly ? { isActive: true } : undefined, orderBy: { displayOrder: "asc" } });
}
export function findPlan(db: Db, id: string) {
  return db.subscriptionPlan.findUnique({ where: { id } });
}
export function findTrialPlan(db: Db) {
  return db.subscriptionPlan.findFirst({ where: { isTrial: true }, orderBy: { displayOrder: "asc" } });
}
export function findPlanByCode(db: Db, code: string) {
  return db.subscriptionPlan.findUnique({ where: { code } });
}
export function createPlan(db: Db, data: Prisma.SubscriptionPlanCreateInput) {
  return db.subscriptionPlan.create({ data });
}
export function updatePlan(db: Db, id: string, data: Prisma.SubscriptionPlanUpdateInput) {
  return db.subscriptionPlan.update({ where: { id }, data });
}

// --- periods ----------------------------------------------------------------------------------------------------

export function findPeriods(db: Db, userId: string) {
  return db.userSubscription.findMany({ where: { userId }, include: { plan: true }, orderBy: { startAt: "desc" } });
}
export function createPeriod(db: Db, data: Prisma.UserSubscriptionUncheckedCreateInput) {
  return db.userSubscription.create({ data, include: { plan: true } });
}
export function updatePeriod(db: Db, id: string, data: Prisma.UserSubscriptionUncheckedUpdateInput) {
  return db.userSubscription.update({ where: { id }, data, include: { plan: true } });
}
export function findPeriodByPayment(db: Db, paymentId: string) {
  return db.userSubscription.findUnique({ where: { paymentId }, include: { plan: true } });
}
/** Access periods whose end has passed but are still marked as giving access. */
export function findLapsedPeriods(db: Db, now: Date) {
  return db.userSubscription.findMany({ where: { status: { in: ["TRIAL", "ACTIVE"] }, endAt: { lte: now } }, include: { plan: true } });
}
export function markPeriodsExpired(db: Db, ids: string[]) {
  return db.userSubscription.updateMany({ where: { id: { in: ids }, status: { in: ["TRIAL", "ACTIVE"] } }, data: { status: "EXPIRED" } });
}
/** Access periods ending within the window - candidates for a reminder. */
export function findPeriodsEndingBetween(db: Db, from: Date, to: Date) {
  return db.userSubscription.findMany({ where: { status: { in: ["TRIAL", "ACTIVE"] }, endAt: { gt: from, lte: to } }, include: { plan: true } });
}
/** Unpaid orders' placeholder periods older than `before`. */
export function findStalePending(db: Db, before: Date) {
  return db.userSubscription.findMany({ where: { status: "PENDING_PAYMENT", createdAt: { lt: before } } });
}

// --- payments -----------------------------------------------------------------------------------------------------

export function createPayment(db: Db, data: Prisma.PaymentTransactionUncheckedCreateInput) {
  return db.paymentTransaction.create({ data });
}
export function updatePayment(db: Db, id: string, data: Prisma.PaymentTransactionUncheckedUpdateInput) {
  return db.paymentTransaction.update({ where: { id }, data });
}
export function findPayment(db: Db, id: string) {
  return db.paymentTransaction.findUnique({ where: { id }, include: { plan: true, user: { select: { id: true, email: true, name: true } } } });
}
export function findPaymentByOrder(db: Db, providerOrderId: string) {
  return db.paymentTransaction.findUnique({ where: { providerOrderId } });
}
/**
 * Marks a payment PAID unless it already is - the idempotency guard: of two callbacks racing for the same payment
 * (the checkout handler and the webhook), exactly one gets `true`.
 */
export async function claimPaid(db: Db, id: string, data: { providerPaymentId: string | null; paidAt: Date; receiptNumber: string }): Promise<boolean> {
  const result = await db.paymentTransaction.updateMany({ where: { id, status: { not: "PAID" } }, data: { ...data, status: "PAID", failureReason: null } });
  return result.count === 1;
}
/** Marks a payment FAILED - never one that's already PAID. */
export async function markPaymentFailed(db: Db, id: string, reason: string): Promise<boolean> {
  const result = await db.paymentTransaction.updateMany({ where: { id, status: "CREATED" }, data: { status: "FAILED", failureReason: reason.slice(0, 500) } });
  return result.count === 1;
}
export function countPaidPayments(db: Db, userId: string) {
  return db.paymentTransaction.count({ where: { userId, status: "PAID", amountPaise: { gt: 0 } } });
}
export function listUserPayments(db: Db, userId: string) {
  return db.paymentTransaction.findMany({ where: { userId }, include: { plan: true, subscription: true }, orderBy: { createdAt: "desc" }, take: 100 });
}
export function listPayments(db: Db, filter: { status?: "CREATED" | "PAID" | "FAILED"; q?: string; take: number; skip: number }) {
  const where: Prisma.PaymentTransactionWhereInput = {
    ...(filter.status ? { status: filter.status } : {}),
    ...(filter.q ? { OR: [{ user: { email: { contains: filter.q, mode: "insensitive" } } }, { providerOrderId: filter.q }, { providerPaymentId: filter.q }, { receiptNumber: filter.q }] } : {}),
  };
  return Promise.all([
    db.paymentTransaction.findMany({ where, include: { plan: true, user: { select: { id: true, email: true, name: true } } }, orderBy: { createdAt: "desc" }, take: filter.take, skip: filter.skip }),
    db.paymentTransaction.count({ where }),
  ]);
}
export function findStaleCreatedPayments(db: Db, before: Date) {
  return db.paymentTransaction.findMany({ where: { status: "CREATED", createdAt: { lt: before } } });
}

// --- coupons & offers ------------------------------------------------------------------------------------------

export function findCouponByCode(db: Db, code: string) {
  return db.coupon.findUnique({ where: { code: code.trim().toUpperCase() } });
}
export function findCoupon(db: Db, id: string) {
  return db.coupon.findUnique({ where: { id } });
}
export function listCoupons(db: Db) {
  return db.coupon.findMany({ orderBy: { createdAt: "desc" }, include: { _count: { select: { redemptions: true } } } });
}
export function createCoupon(db: Db, data: Prisma.CouponCreateInput) {
  return db.coupon.create({ data });
}
export function updateCoupon(db: Db, id: string, data: Prisma.CouponUpdateInput) {
  return db.coupon.update({ where: { id }, data });
}
export function countUserRedemptions(db: Db, couponId: string, userId: string) {
  return db.couponRedemption.count({ where: { couponId, userId } });
}
/** Coupons an admin chose to list at checkout that are active and within their dates now. */
export function listCheckoutCoupons(db: Db, now: Date) {
  return db.coupon.findMany({
    where: {
      isActive: true,
      showInCheckout: true,
      AND: [{ OR: [{ startsAt: null }, { startsAt: { lte: now } }] }, { OR: [{ endsAt: null }, { endsAt: { gt: now } }] }],
    },
    orderBy: { createdAt: "desc" },
  });
}
/** How many times this user has used each of these coupons. */
export async function countUserRedemptionsByCoupon(db: Db, userId: string, couponIds: string[]): Promise<Map<string, number>> {
  if (couponIds.length === 0) return new Map();
  const rows = await db.couponRedemption.groupBy({ by: ["couponId"], where: { userId, couponId: { in: couponIds } }, _count: { _all: true } });
  return new Map(rows.map((row) => [row.couponId, row._count._all]));
}
/** Takes one use of a coupon if its total limit allows - atomic, so two buyers can't both take the last use. */
export async function takeCouponUse(db: Db, couponId: string): Promise<boolean> {
  const updated = await db.$executeRaw`UPDATE "Coupon" SET "usedCount" = "usedCount" + 1, "updatedAt" = NOW() WHERE "id" = ${couponId} AND ("totalUsageLimit" IS NULL OR "usedCount" < "totalUsageLimit")`;
  return updated === 1;
}
export function createRedemption(db: Db, data: Prisma.CouponRedemptionUncheckedCreateInput) {
  return db.couponRedemption.create({ data });
}
export function listRedemptions(db: Db, couponId: string) {
  return db.couponRedemption.findMany({ where: { couponId }, include: { user: { select: { email: true } } }, orderBy: { createdAt: "desc" }, take: 200 });
}
export function findOffer(db: Db, id: string) {
  return db.promotionalOffer.findUnique({ where: { id } });
}
export function listOffers(db: Db) {
  return db.promotionalOffer.findMany({ orderBy: { startsAt: "desc" } });
}
export function listLiveOffers(db: Db, now: Date) {
  return db.promotionalOffer.findMany({ where: { isActive: true, startsAt: { lte: now }, endsAt: { gt: now } } });
}
export function createOffer(db: Db, data: Prisma.PromotionalOfferCreateInput) {
  return db.promotionalOffer.create({ data });
}
export function updateOffer(db: Db, id: string, data: Prisma.PromotionalOfferUpdateInput) {
  return db.promotionalOffer.update({ where: { id }, data });
}

// --- audit, notices, users ------------------------------------------------------------------------------------

export function audit(db: Db, entry: { userId?: string | null; actorId?: string | null; action: string; details?: Prisma.InputJsonValue }) {
  return db.subscriptionAuditLog.create({ data: { userId: entry.userId ?? null, actorId: entry.actorId ?? null, action: entry.action, details: entry.details } });
}
export function listAudit(db: Db, filter: { userId?: string; take: number }) {
  return db.subscriptionAuditLog.findMany({ where: filter.userId ? { userId: filter.userId } : undefined, orderBy: { createdAt: "desc" }, take: filter.take });
}
/** Writes a notice once per dedupeKey; false when it already existed. */
export async function createNotice(db: Db, data: { userId: string; kind: string; dedupeKey: string; title: string; message: string }): Promise<boolean> {
  const result = await db.subscriptionNotification.createMany({ data: [data], skipDuplicates: true });
  return result.count === 1;
}
export function listNotices(db: Db, userId: string) {
  return db.subscriptionNotification.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: 50 });
}
export function markNoticesRead(db: Db, userId: string, now: Date) {
  return db.subscriptionNotification.updateMany({ where: { userId, readAt: null }, data: { readAt: now } });
}
export function findUser(db: Db, id: string) {
  return db.user.findUnique({ where: { id }, select: { id: true, email: true, name: true, role: true, createdAt: true, tradeAlertPrefs: true, phone: true, phoneVerifiedAt: true } });
}
export function searchUsers(db: Db, q: string, take: number) {
  return db.user.findMany({
    where: q ? { OR: [{ email: { contains: q, mode: "insensitive" } }, { name: { contains: q, mode: "insensitive" } }] } : undefined,
    select: { id: true, email: true, name: true, role: true, createdAt: true },
    orderBy: { createdAt: "desc" },
    take,
  });
}
/** Periods for many users at once (admin lists). */
export function findPeriodsForUsers(db: Db, userIds: string[]) {
  return db.userSubscription.findMany({ where: { userId: { in: userIds } }, include: { plan: true } });
}

// --- overview ------------------------------------------------------------------------------------------------------

export async function overviewCounts(db: Db, now: Date, soon: Date, since30d: Date) {
  const live = { startAt: { lte: now }, endAt: { gt: now } };
  const [activeUsers, trialUsers, everUsers, expiringSoon, revenueAll, revenue30d] = await Promise.all([
    db.userSubscription.findMany({ where: { status: "ACTIVE", ...live }, distinct: ["userId"], select: { userId: true } }),
    db.userSubscription.findMany({ where: { status: "TRIAL", ...live }, distinct: ["userId"], select: { userId: true } }),
    db.userSubscription.findMany({ where: { status: { in: ["TRIAL", "ACTIVE", "EXPIRED", "CANCELLED"] } }, distinct: ["userId"], select: { userId: true } }),
    db.userSubscription.findMany({ where: { status: { in: ["TRIAL", "ACTIVE"] }, endAt: { gt: now, lte: soon } }, include: { plan: true, user: { select: { email: true } } }, orderBy: { endAt: "asc" }, take: 50 }),
    db.paymentTransaction.aggregate({ where: { status: "PAID" }, _sum: { amountPaise: true }, _count: true }),
    db.paymentTransaction.aggregate({ where: { status: "PAID", paidAt: { gte: since30d } }, _sum: { amountPaise: true }, _count: true }),
  ]);
  return { activeUsers, trialUsers, everUsers, expiringSoon, revenueAll, revenue30d };
}
