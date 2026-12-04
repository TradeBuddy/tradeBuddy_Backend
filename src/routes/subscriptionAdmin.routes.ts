import { Router, type NextFunction, type Response } from "express";
import type { Prisma } from "@prisma/client";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { authMiddleware } from "../middleware/auth.middleware.js";
import { adminMiddleware } from "../middleware/admin.middleware.js";
import { validate } from "../middleware/validation.middleware.js";
import { sendSuccess } from "../utils/api-response.js";
import {
  adminPaymentsQuerySchema,
  couponSchema,
  couponUpdateSchema,
  createPlanSchema,
  extendSchema,
  grantSchema,
  offerSchema,
  offerUpdateSchema,
  revokeSchema,
  settingsSchema,
  updatePlanSchema,
  userSearchQuerySchema,
} from "../models/subscription.model.js";
import * as admin from "../services/subscription/subscriptionAdmin.service.js";
import * as subscriptions from "../services/subscription/subscription.service.js";
import * as payments from "../services/subscription/payment.service.js";

/** /api/v1/admin/subscriptions - admins only. Every write is audited with the acting admin. */
const router = Router();
router.use(authMiddleware, adminMiddleware);

const handle =
  (fn: (req: AuthenticatedRequest, res: Response) => Promise<unknown>) =>
  async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      await fn(req, res);
    } catch (error) {
      next(error);
    }
  };
const actor = (req: AuthenticatedRequest) => req.user!.userId;
const id = (req: AuthenticatedRequest) => String(req.params.id);

router.get("/overview", handle(async (_req, res) => sendSuccess(res, await admin.overview(), "Subscription overview")));

router.get("/plans", handle(async (_req, res) => sendSuccess(res, await admin.listPlans(), "Plans")));
router.post("/plans", validate(createPlanSchema), handle(async (req, res) => sendSuccess(res, await admin.createPlan(req.body, actor(req)), "Plan created", 201)));
router.put("/plans/:id", validate(updatePlanSchema), handle(async (req, res) => sendSuccess(res, await admin.updatePlan(id(req), req.body, actor(req)), "Plan updated")));

router.get("/coupons", handle(async (_req, res) => sendSuccess(res, await admin.listCoupons(), "Coupons")));
router.post("/coupons", validate(couponSchema), handle(async (req, res) => sendSuccess(res, await admin.createCoupon(req.body as Prisma.CouponCreateInput, actor(req)), "Coupon created", 201)));
router.put("/coupons/:id", validate(couponUpdateSchema), handle(async (req, res) => sendSuccess(res, await admin.updateCoupon(id(req), req.body, actor(req)), "Coupon updated")));
router.get("/coupons/:id/redemptions", handle(async (req, res) => sendSuccess(res, await admin.couponRedemptions(id(req)), "Coupon redemptions")));

router.get("/offers", handle(async (_req, res) => sendSuccess(res, await admin.listOffers(), "Offers")));
router.post("/offers", validate(offerSchema), handle(async (req, res) => sendSuccess(res, await admin.createOffer(req.body as Prisma.PromotionalOfferCreateInput, actor(req)), "Offer created", 201)));
router.put("/offers/:id", validate(offerUpdateSchema), handle(async (req, res) => sendSuccess(res, await admin.updateOffer(id(req), req.body, actor(req)), "Offer updated")));

router.get("/settings", handle(async (_req, res) => sendSuccess(res, await admin.getSettings(), "Subscription settings")));
router.put("/settings", validate(settingsSchema), handle(async (req, res) => sendSuccess(res, await admin.updateSettings(req.body, actor(req)), "Settings updated")));

router.get("/users", validate(userSearchQuerySchema, "query"), handle(async (req, res) => sendSuccess(res, await admin.searchUsers((req.query as unknown as { q: string }).q), "Users")));
router.get("/users/:id", handle(async (req, res) => sendSuccess(res, await admin.userDetail(id(req)), "User subscription")));
router.post("/users/:id/grant", validate(grantSchema), handle(async (req, res) => {
  await subscriptions.adminGrant(id(req), req.body, actor(req));
  sendSuccess(res, await admin.userDetail(id(req)), "Access granted");
}));
router.post("/users/:id/extend", validate(extendSchema), handle(async (req, res) => {
  await subscriptions.adminExtend(id(req), req.body, actor(req));
  sendSuccess(res, await admin.userDetail(id(req)), "Access extended");
}));
router.post("/users/:id/revoke", validate(revokeSchema), handle(async (req, res) => {
  await subscriptions.cancel(id(req), "IMMEDIATE", (req.body as { reason: string }).reason, actor(req));
  sendSuccess(res, await admin.userDetail(id(req)), "Access revoked");
}));

router.get("/payments", validate(adminPaymentsQuerySchema, "query"), handle(async (req, res) => sendSuccess(res, await admin.listPayments(req.query as never), "Payments")));
router.get("/payments/:id/receipt", handle(async (req, res) => sendSuccess(res, await payments.getReceipt(actor(req), id(req), true), "Receipt")));
router.get("/audit", handle(async (req, res) => sendSuccess(res, await admin.auditLog(typeof req.query.userId === "string" ? req.query.userId : undefined), "Audit log")));

export default router;
