import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/errors.js";
import * as repo from "../../repositories/subscription.repository.js";
import { ALL_FEATURES, accessEndsAt, addDays, currentPeriod, daysLeft, hasUsedTrial, istDaysUntil, nextPaidStart, trialCarryOverMs, upcomingPeriods, type FeatureKey, type PeriodLike } from "./periods.js";
import { bestOffer, checkoutCouponChoices, couponProblem, priceQuote, type CheckoutCouponChoice, type CouponInput, type OfferInput, type Quote } from "./pricing.js";
import { choosePlanLink, istDate, istTime, mySubscriptionLink, notify, renewLink } from "./subscriptionNotices.service.js";

type PeriodRow = Awaited<ReturnType<typeof repo.findPeriods>>[number];
type PlanRow = NonNullable<Awaited<ReturnType<typeof repo.findPlan>>>;

export interface PeriodDto {
  id: string;
  planId: string;
  planName: string;
  planCode: string;
  status: string;
  source: string;
  startAt: string;
  endAt: string;
  renewalReminders: boolean;
  cancelledAt: string | null;
  amountPaise: number;
}

export interface AccessDto {
  /** Premium features are on (or subscriptions aren't enforced yet). */
  active: boolean;
  status: "TRIAL" | "ACTIVE" | "EXPIRED" | "NONE";
  planName: string | null;
  planCode: string | null;
  features: string[];
  /** When access ends, following renewals already bought. */
  endsAt: string | null;
  daysLeft: number;
  /** Cancelled: access continues to endsAt, no renewal reminders. */
  cancelAtPeriodEnd: boolean;
  /**
   * With status EXPIRED: what ran out last - the free trial or a plan (bought or granted) - and when. Lets the client
   * say "your free trial has ended" rather than treating a trial user as a lapsed subscriber. Null otherwise.
   */
  endedFrom: "TRIAL" | "PLAN" | null;
  endedAt: string | null;
}

export interface SubscriptionStatusDto {
  enforced: boolean;
  access: AccessDto;
  current: PeriodDto | null;
  upcoming: PeriodDto[];
  history: PeriodDto[];
  trialAvailable: boolean;
  trialDays: number;
}

const toDto = (period: PeriodRow): PeriodDto => ({
  id: period.id,
  planId: period.planId,
  planName: period.plan.name,
  planCode: period.plan.code,
  status: period.status,
  source: period.source,
  startAt: period.startAt.toISOString(),
  endAt: period.endAt.toISOString(),
  renewalReminders: period.renewalReminders,
  cancelledAt: period.cancelledAt?.toISOString() ?? null,
  amountPaise: period.amountPaise,
});

export function accessFrom(periods: PeriodRow[], now: Date): AccessDto {
  const current = currentPeriod(periods as unknown as PeriodLike[], now) as unknown as PeriodRow | null;
  if (!current) {
    const hadAny = periods.some((period) => period.status !== "PENDING_PAYMENT");
    const last = lastEnded(periods, now);
    return {
      active: false,
      status: hadAny ? "EXPIRED" : "NONE",
      planName: null,
      planCode: null,
      features: [],
      endsAt: null,
      daysLeft: 0,
      cancelAtPeriodEnd: false,
      endedFrom: hadAny && last ? (last.period.source === "TRIAL" ? "TRIAL" : "PLAN") : null,
      endedAt: hadAny && last ? last.endedAt.toISOString() : null,
    };
  }
  const endsAt = accessEndsAt(periods as unknown as PeriodLike[], now);
  // An empty feature list on a plan means every premium feature (older plans, or an admin who cleared it).
  const features = current.plan.features.length ? current.plan.features : ALL_FEATURES;
  return {
    active: true,
    status: current.status === "TRIAL" ? "TRIAL" : "ACTIVE",
    planName: current.plan.name,
    planCode: current.plan.code,
    features,
    endsAt: endsAt?.toISOString() ?? null,
    daysLeft: daysLeft(endsAt, now),
    cancelAtPeriodEnd: current.cancelledAt !== null && current.status !== "CANCELLED",
    endedFrom: null,
    endedAt: null,
  };
}

/** The access period that ended most recently (a period cancelled straight away ends when it was cancelled). */
function lastEnded(periods: PeriodRow[], now: Date): { period: PeriodRow; endedAt: Date } | null {
  let best: { period: PeriodRow; endedAt: Date } | null = null;
  for (const period of periods) {
    if (period.status === "PENDING_PAYMENT" || period.startAt > now) continue;
    const cut = period.status === "CANCELLED" && period.cancelledAt && period.cancelledAt < period.endAt ? period.cancelledAt : period.endAt;
    const endedAt = cut < now ? cut : now;
    if (!best || endedAt > best.endedAt) best = { period, endedAt };
  }
  return best;
}

// --- premium access (cached - checked on every premium request) --------------------------------------------------

const ACCESS_TTL_MS = 30_000;
const accessCache = new Map<string, { at: number; access: Promise<AccessDto> }>();

export function forgetAccess(userId: string): void {
  accessCache.delete(userId);
}
export function resetAccessCache(): void {
  accessCache.clear();
}

export function getAccess(userId: string, now = new Date()): Promise<AccessDto> {
  const hit = accessCache.get(userId);
  if (hit && now.getTime() - hit.at < ACCESS_TTL_MS) return hit.access;
  const access = repo.findPeriods(repo.client(), userId).then((periods) => accessFrom(periods, now));
  access.catch(() => accessCache.delete(userId));
  accessCache.set(userId, { at: now.getTime(), access });
  return access;
}

/** Whether this user may use a premium feature. Admins always may; with enforcement off, everyone may. */
export async function canUse(user: { userId: string; role?: string }, feature: FeatureKey, now = new Date()): Promise<boolean> {
  if (!env.subscriptions.enforce || user.role === "ADMIN") return true;
  const access = await getAccess(user.userId, now);
  return access.active && access.features.includes(feature);
}

/** canUse for a connection that only knows the user id (the radar socket) - the role is looked up only when needed. */
export async function canUseById(userId: string, feature: FeatureKey, now = new Date()): Promise<boolean> {
  if (!env.subscriptions.enforce) return true;
  if (await canUse({ userId }, feature, now)) return true;
  const user = await repo.findUser(repo.client(), userId).catch(() => null);
  return user?.role === "ADMIN";
}

// --- user status & trial ------------------------------------------------------------------------------------------

export async function getStatus(userId: string, now = new Date()): Promise<SubscriptionStatusDto> {
  const db = repo.client();
  const [periods, settings, trialPlan] = await Promise.all([repo.findPeriods(db, userId), repo.getSettings(db), repo.findTrialPlan(db)]);
  const like = periods as unknown as PeriodLike[];
  const current = currentPeriod(like, now) as unknown as PeriodRow | null;
  return {
    enforced: env.subscriptions.enforce,
    access: accessFrom(periods, now),
    current: current ? toDto(current) : null,
    upcoming: (upcomingPeriods(like, now) as unknown as PeriodRow[]).map(toDto),
    history: periods.filter((period) => period.status !== "PENDING_PAYMENT").slice(0, 30).map(toDto),
    trialAvailable: Boolean(trialPlan?.isActive) && !hasUsedTrial(like),
    trialDays: settings.trialDays,
  };
}

/** Starts the one free trial an account gets. */
export async function startTrial(userId: string, now = new Date()): Promise<SubscriptionStatusDto> {
  const period = await repo.transaction(async (db) => {
    const [periods, settings, plan] = await Promise.all([repo.findPeriods(db, userId), repo.getSettings(db), repo.findTrialPlan(db)]);
    if (!plan || !plan.isActive) throw new BadRequestError("The free trial isn't available right now");
    if (hasUsedTrial(periods as unknown as PeriodLike[])) throw new ConflictError("This account has already used its free trial");
    if (currentPeriod(periods as unknown as PeriodLike[], now)) throw new ConflictError("You already have an active subscription");
    const created = await repo.createPeriod(db, { userId, planId: plan.id, status: "TRIAL", source: "TRIAL", startAt: now, endAt: addDays(now, settings.trialDays), amountPaise: 0 });
    await repo.audit(db, { userId, actorId: userId, action: "TRIAL_STARTED", details: { periodId: created.id, days: settings.trialDays } });
    return created;
  });
  forgetAccess(userId);
  await notify(userId, "TRIAL_STARTED", `${period.id}:started`, "Free trial started", `Your free trial is on until ${istDate(period.endAt)}. Every premium feature is included. We'll remind you before it ends.`, mySubscriptionLink());
  return getStatus(userId, now);
}

// --- pricing ---------------------------------------------------------------------------------------------------------

/** The price this user would pay for a plan, with the coupon validated. Throws on an unusable coupon. */
export async function quoteFor(userId: string, planId: string, couponCode: string | null | undefined, now = new Date(), db: repo.Db = repo.client()): Promise<{ plan: PlanRow; quote: Quote }> {
  const plan = await repo.findPlan(db, planId);
  if (!plan || !plan.isActive) throw new NotFoundError("That plan isn't available");
  if (plan.isTrial) throw new BadRequestError("The free trial isn't bought - start it from the pricing page");
  const [settings, offers, paidBefore] = await Promise.all([repo.getSettings(db), repo.listLiveOffers(db, now), repo.countPaidPayments(db, userId)]);
  const isFirstPurchase = paidBefore === 0;
  const offer = bestOffer(offers as OfferInput[], plan, { now, isFirstPurchase });
  let coupon: CouponInput | null = null;
  const code = couponCode?.trim();
  if (code) {
    const found = await repo.findCouponByCode(db, code);
    if (!found) throw new BadRequestError("That coupon code isn't valid");
    const userRedemptions = await repo.countUserRedemptions(db, found.id, userId);
    const problem = couponProblem(found as CouponInput, plan, { now, isFirstPurchase, userRedemptions });
    if (problem) throw new BadRequestError(problem);
    coupon = found as CouponInput;
  }
  const quote = priceQuote({ plan, offer, coupon, taxBps: settings.taxBps, taxLabel: settings.taxLabel, allowStacking: settings.allowStacking });
  return { plan, quote };
}

export interface CheckoutOffersDto {
  planId: string;
  /** The price with no coupon - the automatic offer (if any) already in it. */
  baseline: Quote;
  /** The automatic offer on this plan, applied without a code. */
  autoOffer: { id: string; name: string; description: string | null; discountPaise: number; endsAt: string } | null;
  coupons: (Omit<CheckoutCouponChoice, "endsAt" | "planIds"> & { endsAt: string | null; planNames: string[] })[];
}

/**
 * The offers a buyer can pick from for one plan: the automatic offer and the coupons an admin listed at checkout, each
 * priced for this buyer. Applying one still goes through /quote and /checkout, which check it again.
 */
export async function checkoutOffersFor(userId: string, planId: string, now = new Date(), db: repo.Db = repo.client()): Promise<CheckoutOffersDto> {
  const plan = await repo.findPlan(db, planId);
  if (!plan || !plan.isActive) throw new NotFoundError("That plan isn't available");
  if (plan.isTrial) throw new BadRequestError("The free trial isn't bought - start it from the pricing page");
  const [settings, offers, paidBefore, listed, plans] = await Promise.all([
    repo.getSettings(db),
    repo.listLiveOffers(db, now),
    repo.countPaidPayments(db, userId),
    repo.listCheckoutCoupons(db, now),
    repo.listPlans(db, true),
  ]);
  const isFirstPurchase = paidBefore === 0;
  const offer = bestOffer(offers as OfferInput[], plan, { now, isFirstPurchase });
  const used = await repo.countUserRedemptionsByCoupon(db, userId, listed.map((coupon) => coupon.id));
  const { baseline, choices } = checkoutCouponChoices({
    plan,
    offer,
    coupons: listed.map((coupon) => ({ coupon: coupon as CouponInput & { description: string | null }, userRedemptions: used.get(coupon.id) ?? 0 })),
    now,
    isFirstPurchase,
    taxBps: settings.taxBps,
    taxLabel: settings.taxLabel,
    allowStacking: settings.allowStacking,
  });
  const planName = new Map(plans.map((row) => [row.id, row.name]));
  const fullOffer = offer ? offers.find((row) => row.id === offer.id) : undefined;
  return {
    planId: plan.id,
    baseline,
    autoOffer:
      offer && baseline.offer
        ? { id: offer.id, name: offer.name, description: fullOffer?.description ?? null, discountPaise: baseline.offer.discountPaise, endsAt: offer.endsAt.toISOString() }
        : null,
    coupons: choices.map(({ endsAt, planIds, ...choice }) => ({
      ...choice,
      endsAt: endsAt ? endsAt.toISOString() : null,
      // Plans that are no longer sold are left out of the names.
      planNames: planIds.map((id) => planName.get(id)).filter((name): name is string => Boolean(name)),
    })),
  };
}

// --- activation (called by the payment service inside its transaction) ----------------------------------------------

/**
 * Turns a verified payment into access, inside the caller's transaction. A renewal starts where the paid access
 * already bought ends (never overlapping). Buying during a free trial ends the trial now and adds its unused time to
 * the end of the paid period (7 trial days left + a 30-day plan = 37 days), so buying early never costs trial days.
 */
export async function activatePaidPeriod(db: repo.Db, input: { userId: string; plan: PlanRow; paymentId: string; couponId: string | null; amountPaise: number; now: Date }) {
  const periods = await repo.findPeriods(db, input.userId);
  const like = periods as unknown as PeriodLike[];
  const startAt = nextPaidStart(like, input.now);
  const trialCarryMs = trialCarryOverMs(like, input.now, startAt);
  for (const period of periods) {
    if (period.status === "TRIAL" && period.endAt > input.now) await repo.updatePeriod(db, period.id, { endAt: input.now, status: "EXPIRED" });
  }
  const renewal = startAt > input.now;
  const endAt = new Date(addDays(startAt, input.plan.durationDays).getTime() + trialCarryMs);
  const pending = await repo.findPeriodByPayment(db, input.paymentId);
  const data = { status: "ACTIVE" as const, source: "PURCHASE" as const, startAt, endAt, planId: input.plan.id, couponId: input.couponId, amountPaise: input.amountPaise, renewalReminders: true, cancelledAt: null, cancelReason: null };
  const period = pending ? await repo.updatePeriod(db, pending.id, data) : await repo.createPeriod(db, { userId: input.userId, paymentId: input.paymentId, ...data });
  return { period, renewal, trialCarryMs };
}

// --- cancellation ----------------------------------------------------------------------------------------------------

export type CancelMode = "END_OF_PERIOD" | "IMMEDIATE";

/**
 * END_OF_PERIOD: access continues until it ends; no renewal reminders - nothing is ever charged automatically.
 * IMMEDIATE: premium access stops now (current and already-bought future periods). Phase one has no refunds.
 */
export async function cancel(userId: string, mode: CancelMode, reason: string | null, actorId: string, now = new Date()): Promise<SubscriptionStatusDto> {
  const changed = await repo.transaction(async (db) => {
    const periods = await repo.findPeriods(db, userId);
    const live = periods.filter((period) => (period.status === "TRIAL" || period.status === "ACTIVE") && period.endAt > now);
    if (live.length === 0) throw new BadRequestError("There's no active subscription to cancel");
    for (const period of live) {
      if (mode === "END_OF_PERIOD") await repo.updatePeriod(db, period.id, { renewalReminders: false, cancelledAt: now, cancelReason: reason });
      else await repo.updatePeriod(db, period.id, { status: "CANCELLED", cancelledAt: now, cancelReason: reason, endAt: period.startAt > now ? period.startAt : now });
    }
    await repo.audit(db, { userId, actorId, action: mode === "IMMEDIATE" ? "ACCESS_REVOKED" : "CANCELLED_AT_PERIOD_END", details: { periods: live.map((period) => period.id), reason } });
    return { last: live.reduce((a, b) => (a.endAt > b.endAt ? a : b)) };
  });
  forgetAccess(userId);
  const message = mode === "IMMEDIATE" ? "Premium access has been stopped. Your settings, watchlist and history are kept." : `You keep premium access until ${istDate(changed.last.endAt)}. Nothing renews automatically.`;
  await notify(userId, "CANCELLED", `${changed.last.id}:cancel:${mode}`, "Subscription cancelled", message, mySubscriptionLink());
  return getStatus(userId, now);
}

// --- admin grants ----------------------------------------------------------------------------------------------------

/** A free period on a plan (e.g. a goodwill grant) - chained after any paid access, audited. */
export async function adminGrant(userId: string, input: { planId: string; days: number; reason: string }, actorId: string, now = new Date()) {
  const period = await repo.transaction(async (db) => {
    const [user, plan, periods] = await Promise.all([repo.findUser(db, userId), repo.findPlan(db, input.planId), repo.findPeriods(db, userId)]);
    if (!user) throw new NotFoundError("User not found");
    if (!plan || plan.isTrial) throw new BadRequestError("Pick a paid plan to grant");
    const startAt = nextPaidStart(periods as unknown as PeriodLike[], now);
    const created = await repo.createPeriod(db, { userId, planId: plan.id, status: "ACTIVE", source: "ADMIN_GRANT", startAt, endAt: addDays(startAt, input.days), amountPaise: 0 });
    await repo.audit(db, { userId, actorId, action: "ACCESS_GRANTED", details: { periodId: created.id, planId: plan.id, days: input.days, reason: input.reason } });
    return created;
  });
  forgetAccess(userId);
  await notify(userId, "ACCESS_GRANTED", `${period.id}:granted`, "Premium access added", `${period.plan.name} access was added to your account, until ${istDate(period.endAt)}.`, mySubscriptionLink());
  return period;
}

/** Adds days to the end of the user's access (the last period in the chain), audited. */
export async function adminExtend(userId: string, input: { days: number; reason: string }, actorId: string, now = new Date()) {
  const period = await repo.transaction(async (db) => {
    const periods = await repo.findPeriods(db, userId);
    const live = periods.filter((p) => (p.status === "TRIAL" || p.status === "ACTIVE") && p.endAt > now);
    if (live.length === 0) throw new BadRequestError("No active access to extend - grant a plan instead");
    const last = live.reduce((a, b) => (a.endAt > b.endAt ? a : b));
    const updated = await repo.updatePeriod(db, last.id, { endAt: addDays(last.endAt, input.days) });
    await repo.audit(db, { userId, actorId, action: "ACCESS_EXTENDED", details: { periodId: last.id, days: input.days, from: last.endAt.toISOString(), to: updated.endAt.toISOString(), reason: input.reason } });
    return updated;
  });
  forgetAccess(userId);
  await notify(userId, "ACCESS_GRANTED", `${period.id}:extended:${period.endAt.toISOString()}`, "Access extended", `Your premium access now runs until ${istDate(period.endAt)}.`, mySubscriptionLink());
  return period;
}

// --- sweep: expiries, reminders, abandoned orders ----------------------------------------------------------------------

export async function runSubscriptionSweep(now = new Date()): Promise<{ expired: number; reminders: number; abandoned: number }> {
  const db = repo.client();
  const settings = await repo.getSettings(db);

  // 1. Periods past their end stop being "live" rows.
  const lapsed = await repo.findLapsedPeriods(db, now);
  if (lapsed.length) await repo.markPeriodsExpired(db, lapsed.map((period) => period.id));
  for (const userId of new Set(lapsed.map((period) => period.userId))) {
    forgetAccess(userId);
    const periods = await repo.findPeriods(db, userId);
    // Still covered by a renewal or grant - nothing to tell them.
    if (currentPeriod(periods as unknown as PeriodLike[], now)) continue;
    const last = lapsed.filter((period) => period.userId === userId).reduce((a, b) => (a.endAt > b.endAt ? a : b));
    const trial = last.source === "TRIAL";
    await notify(
      userId,
      "EXPIRED",
      `${last.id}:expired`,
      trial ? "Free trial ended" : `Your ${last.plan.name} plan has expired`,
      trial
        ? "Your free trial has ended. Choose a plan to keep using the Radar and premium tools - your settings and history are kept."
        : `Your ${last.plan.name} plan ended on ${istDate(last.endAt)}. Renew any time - your settings, watchlist and history are kept.`,
      trial ? choosePlanLink() : renewLink(last.plan)
    );
  }

  // 2. Reminders before the end of access (only for the end of the chain - not a period a renewal follows), on the
  // configured days before the expiry date (IST calendar days; 0 = on the expiry date itself). Each is sent once.
  const maxDays = Math.max(...settings.trialReminderDays, ...settings.paidReminderDays, 0);
  let reminders = 0;
  const ending = await repo.findPeriodsEndingBetween(db, now, addDays(now, maxDays + 1));
  for (const period of ending) {
    if (!period.renewalReminders) continue;
    const periods = await repo.findPeriods(db, period.userId);
    const chainEnd = accessEndsAt(periods as unknown as PeriodLike[], now);
    if (!chainEnd || chainEnd.getTime() !== period.endAt.getTime()) continue;
    const left = istDaysUntil(period.endAt, now);
    const trial = period.source === "TRIAL";
    // The tightest reminder due now (0 before 1 before 3 ...), each sent once.
    const due = [...(trial ? settings.trialReminderDays : settings.paidReminderDays)].sort((a, b) => a - b).find((day) => left <= day);
    if (due === undefined) continue;
    const when = left <= 0 ? `today at ${istTime(period.endAt)}` : left === 1 ? `tomorrow (${istDate(period.endAt)})` : `on ${istDate(period.endAt)}`;
    const sent = trial
      ? await notify(
          period.userId,
          "TRIAL_ENDING",
          `${period.id}:trial-ending:${due}`,
          left <= 0 ? "Your free trial ends today" : `Your free trial ends in ${left} day${left === 1 ? "" : "s"}`,
          `Your free trial ends ${when}. Choose a plan to keep the Radar and every premium tool without a break - your settings and history stay as they are.`,
          choosePlanLink()
        )
      : await notify(
          period.userId,
          "RENEWAL_REMINDER",
          `${period.id}:remind:${due}`,
          left <= 0 ? `Your ${period.plan.name} plan ends today` : `Your ${period.plan.name} plan ends in ${left} day${left === 1 ? "" : "s"}`,
          `Your ${period.plan.name} plan ends ${when}. Renew now - the new period starts when this one ends, so no days are lost.`,
          renewLink(period.plan)
        );
    if (sent) reminders++;
  }

  // 3. Orders never paid: the placeholder period is dropped and the payment marked abandoned.
  const before = new Date(now.getTime() - env.subscriptions.pendingOrderTtlMs);
  let abandoned = 0;
  for (const period of await repo.findStalePending(db, before)) {
    await repo.updatePeriod(db, period.id, { status: "CANCELLED", cancelledAt: now, cancelReason: "Payment not completed" });
    abandoned++;
  }
  for (const payment of await repo.findStaleCreatedPayments(db, before)) await repo.markPaymentFailed(db, payment.id, "Payment not completed in time");

  if (lapsed.length || reminders || abandoned) logger.info({ expired: lapsed.length, reminders, abandoned }, "Subscription sweep");
  return { expired: lapsed.length, reminders, abandoned };
}
