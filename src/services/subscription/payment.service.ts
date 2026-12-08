import type { Prisma } from "@prisma/client";
import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";
import { AppError, BadRequestError, NotFoundError, UnauthorizedError } from "../../utils/errors.js";
import * as repo from "../../repositories/subscription.repository.js";
import * as razorpay from "../../integrations/razorpay/razorpay.client.js";
import { activatePaidPeriod, forgetAccess, getStatus, quoteFor, type SubscriptionStatusDto } from "./subscription.service.js";
import { formatInr, type Quote } from "./pricing.js";
import { durationInWords } from "./periods.js";
import { istDate, mySubscriptionLink, notify } from "./subscriptionNotices.service.js";

/**
 * Checkout: the server prices the plan and creates the Razorpay order (the browser never sets an amount). Access is
 * granted only after the payment is verified - by the checkout handler's signature or the signed webhook, whichever
 * arrives first; the other finds the payment already PAID and does nothing (idempotent).
 */

export class PaymentsUnavailableError extends AppError {
  constructor() {
    super("Online payment isn't set up yet - please try again later", 503, "PAYMENTS_UNAVAILABLE");
  }
}

export interface CheckoutDto {
  /** True when nothing was owed (a 100% coupon) and access is already on. */
  activated: boolean;
  paymentId: string;
  quote: Quote;
  planName: string;
  order: { id: string; amountPaise: number; currency: string; keyId: string } | null;
  status?: SubscriptionStatusDto;
}

const receiptNumberFor = (paymentId: string, at: Date) => `TB-${at.toISOString().slice(0, 10).replace(/-/g, "")}-${paymentId.slice(-8).toUpperCase()}`;

export async function createCheckout(userId: string, planId: string, couponCode: string | null | undefined, now = new Date()): Promise<CheckoutDto> {
  const { plan, quote } = await quoteFor(userId, planId, couponCode, now);
  const base = { userId, planId: plan.id, basePaise: quote.basePaise, discountPaise: quote.discountPaise, taxPaise: quote.taxPaise, amountPaise: quote.totalPaise, couponId: quote.coupon?.id ?? null, offerId: quote.offer?.id ?? null, quote: quote as unknown as Prisma.InputJsonValue };

  // Nothing to pay (e.g. a 100% coupon): no gateway, activated at once - still a recorded, audited transaction.
  if (quote.totalPaise === 0) {
    const payment = await repo.createPayment(repo.client(), { ...base, provider: "NONE" });
    await activatePayment(payment.id, null, now);
    return { activated: true, paymentId: payment.id, quote, planName: plan.name, order: null, status: await getStatus(userId, now) };
  }

  if (!razorpay.isConfigured()) throw new PaymentsUnavailableError();
  const payment = await repo.createPayment(repo.client(), base);
  // The placeholder period that shows "payment pending" until the payment is confirmed.
  await repo.createPeriod(repo.client(), { userId, planId: plan.id, status: "PENDING_PAYMENT", source: "PURCHASE", startAt: now, endAt: now, paymentId: payment.id, couponId: base.couponId, amountPaise: quote.totalPaise });
  try {
    const order = await razorpay.createOrder({ amountPaise: quote.totalPaise, receipt: payment.id, notes: { paymentId: payment.id, userId, plan: plan.code } });
    await repo.updatePayment(repo.client(), payment.id, { providerOrderId: order.id });
    return { activated: false, paymentId: payment.id, quote, planName: plan.name, order: { id: order.id, amountPaise: order.amount, currency: order.currency, keyId: razorpay.publicKeyId() } };
  } catch (error) {
    await repo.markPaymentFailed(repo.client(), payment.id, error instanceof Error ? error.message : "Order creation failed");
    throw error;
  }
}

/**
 * The single place a payment becomes access - one transaction: mark PAID (only once), use the coupon, create or
 * extend the period, audit. Returns false when the payment was already processed.
 */
export async function activatePayment(paymentId: string, providerPaymentId: string | null, now = new Date()): Promise<boolean> {
  const result = await repo.transaction(async (db) => {
    const payment = await repo.findPayment(db, paymentId);
    if (!payment) throw new NotFoundError("Payment not found");
    const claimed = await repo.claimPaid(db, payment.id, { providerPaymentId, paidAt: now, receiptNumber: receiptNumberFor(payment.id, now) });
    if (!claimed) return null;
    if (payment.couponId) {
      // The buyer has paid the coupon price - honoured even if the last use was taken meanwhile; logged for the admin.
      if (!(await repo.takeCouponUse(db, payment.couponId))) logger.warn({ paymentId, couponId: payment.couponId }, "Coupon usage limit reached while a payment was in flight - honoured");
      const quote = payment.quote as unknown as Quote;
      await repo.createRedemption(db, { couponId: payment.couponId, userId: payment.userId, paymentId: payment.id, discountPaise: quote.coupon?.discountPaise ?? 0 });
    }
    const { period, renewal, trialCarryMs } = await activatePaidPeriod(db, { userId: payment.userId, plan: payment.plan, paymentId: payment.id, couponId: payment.couponId, amountPaise: payment.amountPaise, now });
    await repo.audit(db, { userId: payment.userId, action: renewal ? "RENEWED" : "ACTIVATED", details: { paymentId: payment.id, periodId: period.id, amountPaise: payment.amountPaise, providerPaymentId, ...(trialCarryMs > 0 ? { trialCarryOverMs: trialCarryMs } : {}) } });
    return { payment, period, renewal, trialCarryMs };
  });
  if (!result) return false;
  forgetAccess(result.payment.userId);
  const { period, renewal, trialCarryMs } = result;
  await notify(
    result.payment.userId,
    renewal ? "RENEWED" : "ACTIVATED",
    `${result.payment.id}:activated`,
    renewal ? "Payment received - subscription renewed" : "Payment received - subscription active",
    `Thanks - your payment of ${formatInr(result.payment.amountPaise)} was successful. ` +
      (renewal
        ? `Your ${period.plan.name} renewal starts ${istDate(period.startAt)}, right after your current period, and runs until ${istDate(period.endAt)}.`
        : `Your ${period.plan.name} plan is active until ${istDate(period.endAt)}.${trialCarryMs > 0 ? ` That includes the ${durationInWords(trialCarryMs)} left on your free trial.` : ""}`) +
      " Your GST invoice is in My Subscription.",
    mySubscriptionLink("View plan & invoice")
  );
  return true;
}

/** The checkout handler's confirmation - the signature proves Razorpay issued this payment for this order. */
export async function verifyCheckout(userId: string, input: { razorpayOrderId: string; razorpayPaymentId: string; razorpaySignature: string }, now = new Date()): Promise<SubscriptionStatusDto> {
  const payment = await repo.findPaymentByOrder(repo.client(), input.razorpayOrderId);
  if (!payment || payment.userId !== userId) throw new NotFoundError("Payment not found");
  if (!razorpay.verifyPaymentSignature(input.razorpayOrderId, input.razorpayPaymentId, input.razorpaySignature)) {
    logger.warn({ paymentId: payment.id, userId }, "Checkout signature didn't verify - nothing activated");
    throw new BadRequestError("We couldn't verify this payment. If money was taken, it will be confirmed automatically within a few minutes.");
  }
  await activatePayment(payment.id, input.razorpayPaymentId, now);
  return getStatus(userId, now);
}

interface RazorpayWebhook {
  event: string;
  payload?: { payment?: { entity?: { id: string; order_id: string; amount: number; status: string; error_description?: string | null } } };
}

/** Razorpay webhook - verified against the raw body; safe to deliver any number of times. */
export async function handleWebhook(rawBody: Buffer | string | undefined, signature: string | undefined, now = new Date()): Promise<{ handled: string }> {
  if (!env.subscriptions.razorpayWebhookSecret) throw new PaymentsUnavailableError();
  if (!rawBody || !signature || !razorpay.verifyWebhookSignature(rawBody, signature)) throw new UnauthorizedError("Invalid webhook signature");
  const event = JSON.parse(rawBody.toString()) as RazorpayWebhook;
  const entity = event.payload?.payment?.entity;
  if (!entity?.order_id) return { handled: "ignored" };
  const payment = await repo.findPaymentByOrder(repo.client(), entity.order_id);
  if (!payment) return { handled: "unknown-order" };

  if (event.event === "payment.captured" || event.event === "order.paid") {
    if (entity.amount !== payment.amountPaise) {
      logger.error({ paymentId: payment.id, expected: payment.amountPaise, got: entity.amount }, "Webhook amount doesn't match the order - not activated");
      await repo.audit(repo.client(), { userId: payment.userId, action: "PAYMENT_AMOUNT_MISMATCH", details: { paymentId: payment.id, expected: payment.amountPaise, got: entity.amount } });
      return { handled: "amount-mismatch" };
    }
    return { handled: (await activatePayment(payment.id, entity.id, now)) ? "activated" : "duplicate" };
  }
  if (event.event === "payment.failed") {
    await recordFailure(payment.id, entity.error_description || "Payment failed", entity.id);
    return { handled: "failed" };
  }
  return { handled: "ignored" };
}

async function recordFailure(paymentId: string, reason: string, attemptId: string | null) {
  const payment = await repo.findPayment(repo.client(), paymentId);
  if (!payment || payment.status === "PAID") return;
  await repo.markPaymentFailed(repo.client(), paymentId, reason);
  await notify(payment.userId, "PAYMENT_FAILED", `${paymentId}:failed:${attemptId ?? reason}`, "Payment didn't go through", `Your payment of ${formatInr(payment.amountPaise)} for ${payment.plan.name} failed (${reason}). No access was charged for - you can retry from My Subscription.`, mySubscriptionLink("Retry the payment"));
}

/** The browser reports a failed attempt (Razorpay's payment.failed in checkout). Never overrides a PAID payment. */
export async function reportFailure(userId: string, paymentId: string, reason: string): Promise<void> {
  const payment = await repo.findPayment(repo.client(), paymentId);
  if (!payment || payment.userId !== userId) throw new NotFoundError("Payment not found");
  await recordFailure(paymentId, reason.slice(0, 200) || "Payment failed", null);
}

/** Retry a failed or unfinished payment on the same order (Razorpay accepts new attempts until one succeeds). */
export async function retryCheckout(userId: string, paymentId: string, now = new Date()): Promise<CheckoutDto> {
  const payment = await repo.findPayment(repo.client(), paymentId);
  if (!payment || payment.userId !== userId) throw new NotFoundError("Payment not found");
  if (payment.status === "PAID") throw new BadRequestError("This payment is already complete");
  if (!payment.providerOrderId || now.getTime() - payment.createdAt.getTime() > env.subscriptions.pendingOrderTtlMs) {
    throw new BadRequestError("This order has expired - start a new checkout from the pricing page");
  }
  if (!razorpay.isConfigured()) throw new PaymentsUnavailableError();
  await repo.updatePayment(repo.client(), payment.id, { status: "CREATED", failureReason: null });
  const period = await repo.findPeriodByPayment(repo.client(), payment.id);
  if (period && period.status === "CANCELLED") await repo.updatePeriod(repo.client(), period.id, { status: "PENDING_PAYMENT", cancelledAt: null, cancelReason: null });
  return {
    activated: false,
    paymentId: payment.id,
    quote: payment.quote as unknown as Quote,
    planName: payment.plan.name,
    order: { id: payment.providerOrderId, amountPaise: payment.amountPaise, currency: payment.currency, keyId: razorpay.publicKeyId() },
  };
}

// --- history & receipts ------------------------------------------------------------------------------------------------

export interface PaymentDto {
  id: string;
  planName: string;
  status: string;
  amountPaise: number;
  currency: string;
  createdAt: string;
  paidAt: string | null;
  receiptNumber: string | null;
  failureReason: string | null;
  couponCode: string | null;
  /** The plan period this payment bought (once paid): when it starts and ends, and its status. */
  period: { id: string; status: string; startAt: string; endAt: string; cancelledAt: string | null } | null;
}

export async function listPayments(userId: string): Promise<PaymentDto[]> {
  const payments = await repo.listUserPayments(repo.client(), userId);
  return payments.map((payment) => ({
    id: payment.id,
    planName: payment.plan.name,
    status: payment.status,
    amountPaise: payment.amountPaise,
    currency: payment.currency,
    createdAt: payment.createdAt.toISOString(),
    paidAt: payment.paidAt?.toISOString() ?? null,
    receiptNumber: payment.receiptNumber,
    failureReason: payment.failureReason,
    couponCode: (payment.quote as unknown as Quote | null)?.coupon?.code ?? null,
    // Checkout makes a placeholder period for every attempt; only a paid one has real dates.
    period:
      payment.status === "PAID" && payment.subscription && payment.subscription.status !== "PENDING_PAYMENT"
        ? {
            id: payment.subscription.id,
            status: payment.subscription.status,
            startAt: payment.subscription.startAt.toISOString(),
            endAt: payment.subscription.endAt.toISOString(),
            cancelledAt: payment.subscription.cancelledAt?.toISOString() ?? null,
          }
        : null,
  }));
}

export interface ReceiptDto {
  receiptNumber: string;
  paidAt: string;
  business: { name: string; gstin: string | null };
  customer: { name: string | null; email: string };
  planName: string;
  periodStart: string | null;
  periodEnd: string | null;
  quote: Quote;
  provider: string;
  providerPaymentId: string | null;
  providerOrderId: string | null;
}

/** A paid payment's receipt. Users get their own; admins (`asAdmin`) any. */
export async function getReceipt(userId: string, paymentId: string, asAdmin = false): Promise<ReceiptDto> {
  const db = repo.client();
  const payment = await repo.findPayment(db, paymentId);
  if (!payment || (!asAdmin && payment.userId !== userId)) throw new NotFoundError("Payment not found");
  if (payment.status !== "PAID" || !payment.paidAt || !payment.receiptNumber) throw new BadRequestError("A receipt is available once the payment is complete");
  const [settings, period] = await Promise.all([repo.getSettings(db), repo.findPeriodByPayment(db, payment.id)]);
  return {
    receiptNumber: payment.receiptNumber,
    paidAt: payment.paidAt.toISOString(),
    business: { name: settings.businessName, gstin: settings.businessGstin },
    customer: { name: payment.user.name, email: payment.user.email },
    planName: payment.plan.name,
    periodStart: period?.startAt.toISOString() ?? null,
    periodEnd: period?.endAt.toISOString() ?? null,
    quote: payment.quote as unknown as Quote,
    provider: payment.provider,
    providerPaymentId: payment.providerPaymentId,
    providerOrderId: payment.providerOrderId,
  };
}
