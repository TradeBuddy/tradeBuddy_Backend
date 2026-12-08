import { Router, type NextFunction, type Request, type Response } from "express";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { traderOnlyMiddleware } from "../middleware/traderOnly.middleware.js";
import { authMiddleware, optionalAuthMiddleware } from "../middleware/auth.middleware.js";
import { validate } from "../middleware/validation.middleware.js";
import { rateLimit } from "../middleware/rateLimit.middleware.js";
import { sendSuccess } from "../utils/api-response.js";
import { cancelSchema, checkoutOffersQuerySchema, paymentFailureSchema, quoteSchema, verifyCheckoutSchema } from "../models/subscription.model.js";
import * as subscriptions from "../services/subscription/subscription.service.js";
import * as payments from "../services/subscription/payment.service.js";
import * as repo from "../repositories/subscription.repository.js";
import { FEATURE_LABELS } from "../services/subscription/periods.js";
import { planSubtotal } from "../services/subscription/pricing.js";

/**
 * /api/v1/subscriptions - plans (public), the caller's own subscription, checkout and billing. Account, billing and
 * renewal stay reachable after expiry; only premium features are gated (requireFeature, on their own routes).
 */
const router = Router();

const handle =
  (fn: (req: AuthenticatedRequest, res: Response) => Promise<unknown>) =>
  async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      await fn(req, res);
    } catch (error) {
      next(error);
    }
  };
const userId = (req: AuthenticatedRequest) => req.user!.userId;
const quotes = rateLimit("subscription-quote", { windowMs: 60_000, max: 30 });
const checkout = rateLimit("subscription-checkout", { windowMs: 60_000, max: 10 });

// The pricing page - shown signed out too. Prices are list price, the plan's own discount and the result (offers and
// coupons are priced per buyer by /quote).
router.get(
  "/plans",
  optionalAuthMiddleware,
  handle(async (req, res) => {
    const db = repo.client();
    const [plans, settings, offers] = await Promise.all([repo.listPlans(db, true), repo.getSettings(db), repo.listLiveOffers(db, new Date())]);
    const status = req.user ? await subscriptions.getStatus(req.user.userId) : null;
    sendSuccess(res, {
      plans: plans.map((plan) => ({
        id: plan.id,
        code: plan.code,
        name: plan.name,
        description: plan.description,
        isTrial: plan.isTrial,
        durationDays: plan.isTrial ? settings.trialDays : plan.durationDays,
        ...planSubtotal(plan),
        discountPercent: plan.discountPercent,
        features: (plan.features.length ? plan.features : Object.keys(FEATURE_LABELS)).map((key) => FEATURE_LABELS[key as keyof typeof FEATURE_LABELS] ?? key),
        highlight: plan.highlight,
      })),
      offers: offers.map((offer) => ({ id: offer.id, name: offer.name, description: offer.description, planIds: offer.planIds, endsAt: offer.endsAt.toISOString() })),
      tax: { bps: settings.taxBps, label: settings.taxLabel },
      trialAvailable: status ? status.trialAvailable : true,
    }, "Subscription plans");
  })
);

// Razorpay webhook - no session; authenticated by the HMAC signature over the raw body (captured in app.ts).
router.post("/webhooks/razorpay", (req: Request, res: Response, next: NextFunction) => {
  payments
    .handleWebhook((req as Request & { rawBody?: Buffer }).rawBody, req.header("x-razorpay-signature") ?? undefined)
    .then((result) => sendSuccess(res, result, "Webhook processed"))
    .catch(next);
});

router.use(authMiddleware);
// Below here is the caller's own subscription and billing - admins don't subscribe (the plan list above stays public).
router.use(traderOnlyMiddleware);

router.get("/me", handle(async (req, res) => sendSuccess(res, await subscriptions.getStatus(userId(req)), "Your subscription")));
router.post("/trial", checkout, handle(async (req, res) => sendSuccess(res, await subscriptions.startTrial(userId(req)), "Free trial started", 201)));
router.post("/quote", quotes, validate(quoteSchema), handle(async (req, res) => {
  const { planId, couponCode } = req.body as { planId: string; couponCode?: string | null };
  sendSuccess(res, (await subscriptions.quoteFor(userId(req), planId, couponCode)).quote, "Price");
}));
// The coupons and offers to pick from for one plan, each priced for the caller - no code to type.
router.get("/offers", quotes, validate(checkoutOffersQuerySchema, "query"), handle(async (req, res) => {
  sendSuccess(res, await subscriptions.checkoutOffersFor(userId(req), String(req.query.planId)), "Offers for this plan");
}));
router.post("/checkout", checkout, validate(quoteSchema), handle(async (req, res) => {
  const { planId, couponCode } = req.body as { planId: string; couponCode?: string | null };
  sendSuccess(res, await payments.createCheckout(userId(req), planId, couponCode), "Checkout started", 201);
}));
router.post("/checkout/verify", checkout, validate(verifyCheckoutSchema), handle(async (req, res) => sendSuccess(res, await payments.verifyCheckout(userId(req), req.body), "Payment confirmed")));
router.post("/checkout/:id/retry", checkout, handle(async (req, res) => sendSuccess(res, await payments.retryCheckout(userId(req), String(req.params.id)), "Retry the payment")));
router.post("/checkout/:id/failed", validate(paymentFailureSchema), handle(async (req, res) => {
  await payments.reportFailure(userId(req), String(req.params.id), (req.body as { reason: string }).reason);
  sendSuccess(res, null, "Payment failure recorded");
}));
router.post("/cancel", validate(cancelSchema), handle(async (req, res) => {
  const { mode, reason } = req.body as { mode: subscriptions.CancelMode; reason?: string | null };
  sendSuccess(res, await subscriptions.cancel(userId(req), mode, reason ?? null, userId(req)), "Subscription cancelled");
}));
router.get("/payments", handle(async (req, res) => sendSuccess(res, await payments.listPayments(userId(req)), "Payment history")));
router.get("/payments/:id/receipt", handle(async (req, res) => sendSuccess(res, await payments.getReceipt(userId(req), String(req.params.id), req.user?.role === "ADMIN"), "Receipt")));
router.get("/notifications", handle(async (req, res) => sendSuccess(res, await repo.listNotices(repo.client(), userId(req)), "Subscription notices")));
router.post("/notifications/read", handle(async (req, res) => {
  await repo.markNoticesRead(repo.client(), userId(req), new Date());
  sendSuccess(res, null, "Marked read");
}));

export default router;
