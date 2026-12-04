import type { Prisma } from "@prisma/client";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/errors.js";
import * as repo from "../../repositories/subscription.repository.js";
import { accessFrom } from "./subscription.service.js";
import { addDays, ALL_FEATURES } from "./periods.js";

/** Admin views and edits. Every change is audited with the admin who made it. */

export async function overview(now = new Date()) {
  const counts = await repo.overviewCounts(repo.client(), now, addDays(now, 7), addDays(now, -30));
  const live = new Set([...counts.activeUsers, ...counts.trialUsers].map((row) => row.userId));
  return {
    activeSubscribers: counts.activeUsers.length,
    trialUsers: counts.trialUsers.filter((row) => !counts.activeUsers.some((active) => active.userId === row.userId)).length,
    expiredSubscribers: counts.everUsers.filter((row) => !live.has(row.userId)).length,
    upcomingExpirations: counts.expiringSoon.map((period) => ({ userId: period.userId, email: period.user.email, planName: period.plan.name, status: period.status, endAt: period.endAt.toISOString() })),
    revenue: {
      totalPaise: counts.revenueAll._sum.amountPaise ?? 0,
      payments: counts.revenueAll._count,
      last30DaysPaise: counts.revenue30d._sum.amountPaise ?? 0,
      payments30d: counts.revenue30d._count,
    },
  };
}

// --- plans ---------------------------------------------------------------------------------------------------------------

export const listPlans = () => repo.listPlans(repo.client());

/** Adds a paid plan. Trials aren't created here - there's one trial plan and its length lives in settings. */
export async function createPlan(input: Omit<Prisma.SubscriptionPlanCreateInput, "isTrial"> & { features: string[] }, actorId: string) {
  const unknown = input.features.filter((feature) => !(ALL_FEATURES as string[]).includes(feature));
  if (unknown.length) throw new BadRequestError(`Unknown features: ${unknown.join(", ")}`);
  if (await repo.findPlanByCode(repo.client(), input.code)) throw new ConflictError("A plan with that code already exists");
  const plan = await repo.createPlan(repo.client(), { ...input, isTrial: false });
  await repo.audit(repo.client(), { actorId, action: "PLAN_CREATED", details: { planId: plan.id, code: plan.code } });
  return plan;
}

export async function updatePlan(id: string, input: Prisma.SubscriptionPlanUpdateInput & { features?: string[] }, actorId: string) {
  if (input.features) {
    const unknown = input.features.filter((feature) => !(ALL_FEATURES as string[]).includes(feature));
    if (unknown.length) throw new BadRequestError(`Unknown features: ${unknown.join(", ")}`);
  }
  const existing = await repo.findPlan(repo.client(), id);
  if (!existing) throw new NotFoundError("Plan not found");
  const plan = await repo.updatePlan(repo.client(), id, input);
  await repo.audit(repo.client(), { actorId, action: "PLAN_UPDATED", details: { planId: id, changes: input as Prisma.InputJsonValue } });
  return plan;
}

// --- coupons & offers ---------------------------------------------------------------------------------------------------

export const listCoupons = () => repo.listCoupons(repo.client());
export const couponRedemptions = (id: string) => repo.listRedemptions(repo.client(), id);

export async function createCoupon(input: Prisma.CouponCreateInput, actorId: string) {
  if (await repo.findCouponByCode(repo.client(), input.code)) throw new ConflictError("A coupon with that code already exists");
  const coupon = await repo.createCoupon(repo.client(), { ...input, code: input.code.trim().toUpperCase() });
  await repo.audit(repo.client(), { actorId, action: "COUPON_CREATED", details: { couponId: coupon.id, code: coupon.code } });
  return coupon;
}

export async function updateCoupon(id: string, input: Prisma.CouponUpdateInput, actorId: string) {
  if (!(await repo.findCoupon(repo.client(), id))) throw new NotFoundError("Coupon not found");
  const coupon = await repo.updateCoupon(repo.client(), id, input);
  await repo.audit(repo.client(), { actorId, action: "COUPON_UPDATED", details: { couponId: id, changes: input as Prisma.InputJsonValue } });
  return coupon;
}

export const listOffers = () => repo.listOffers(repo.client());

export async function createOffer(input: Prisma.PromotionalOfferCreateInput, actorId: string) {
  const offer = await repo.createOffer(repo.client(), input);
  await repo.audit(repo.client(), { actorId, action: "OFFER_CREATED", details: { offerId: offer.id, name: offer.name } });
  return offer;
}

export async function updateOffer(id: string, input: Prisma.PromotionalOfferUpdateInput, actorId: string) {
  const offer = await repo.updateOffer(repo.client(), id, input);
  await repo.audit(repo.client(), { actorId, action: "OFFER_UPDATED", details: { offerId: id, changes: input as Prisma.InputJsonValue } });
  return offer;
}

// --- settings ------------------------------------------------------------------------------------------------------------

export const getSettings = () => repo.getSettings(repo.client());

export async function updateSettings(input: Prisma.SubscriptionSettingsUpdateInput, actorId: string) {
  const settings = await repo.updateSettings(repo.client(), input);
  await repo.audit(repo.client(), { actorId, action: "SETTINGS_UPDATED", details: { changes: input as Prisma.InputJsonValue } });
  return settings;
}

// --- users & payments ----------------------------------------------------------------------------------------------------

export async function searchUsers(q: string, now = new Date()) {
  const users = await repo.searchUsers(repo.client(), q.trim(), 50);
  const periods = await repo.findPeriodsForUsers(repo.client(), users.map((user) => user.id));
  return users.map((user) => ({ ...user, createdAt: user.createdAt.toISOString(), access: accessFrom(periods.filter((period) => period.userId === user.id), now) }));
}

export async function userDetail(userId: string, now = new Date()) {
  const db = repo.client();
  const [user, periods, payments, auditLog] = await Promise.all([repo.findUser(db, userId), repo.findPeriods(db, userId), repo.listUserPayments(db, userId), repo.listAudit(db, { userId, take: 100 })]);
  if (!user) throw new NotFoundError("User not found");
  return {
    user: { id: user.id, email: user.email, name: user.name, role: user.role, createdAt: user.createdAt.toISOString() },
    access: accessFrom(periods, now),
    periods: periods.map((period) => ({ id: period.id, planName: period.plan.name, status: period.status, source: period.source, startAt: period.startAt.toISOString(), endAt: period.endAt.toISOString(), cancelledAt: period.cancelledAt?.toISOString() ?? null, cancelReason: period.cancelReason, amountPaise: period.amountPaise })),
    payments: payments.map((payment) => ({ id: payment.id, planName: payment.plan.name, status: payment.status, amountPaise: payment.amountPaise, createdAt: payment.createdAt.toISOString(), paidAt: payment.paidAt?.toISOString() ?? null, receiptNumber: payment.receiptNumber, failureReason: payment.failureReason, providerPaymentId: payment.providerPaymentId })),
    audit: auditLog.map((entry) => ({ id: entry.id, action: entry.action, actorId: entry.actorId, details: entry.details, createdAt: entry.createdAt.toISOString() })),
  };
}

export async function listPayments(filter: { status?: "CREATED" | "PAID" | "FAILED"; q?: string; page: number; pageSize: number }) {
  const [rows, total] = await repo.listPayments(repo.client(), { status: filter.status, q: filter.q?.trim() || undefined, take: filter.pageSize, skip: (filter.page - 1) * filter.pageSize });
  return {
    total,
    items: rows.map((payment) => ({ id: payment.id, user: payment.user, planName: payment.plan.name, status: payment.status, amountPaise: payment.amountPaise, provider: payment.provider, providerOrderId: payment.providerOrderId, providerPaymentId: payment.providerPaymentId, receiptNumber: payment.receiptNumber, failureReason: payment.failureReason, createdAt: payment.createdAt.toISOString(), paidAt: payment.paidAt?.toISOString() ?? null })),
  };
}

export async function auditLog(userId?: string) {
  const rows = await repo.listAudit(repo.client(), { userId, take: 200 });
  return rows.map((entry) => ({ id: entry.id, userId: entry.userId, actorId: entry.actorId, action: entry.action, details: entry.details, createdAt: entry.createdAt.toISOString() }));
}
