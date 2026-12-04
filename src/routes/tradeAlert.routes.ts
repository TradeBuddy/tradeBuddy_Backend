import { Router, type NextFunction, type Response } from "express";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { authMiddleware } from "../middleware/auth.middleware.js";
import { validate } from "../middleware/validation.middleware.js";
import { rateLimit } from "../middleware/rateLimit.middleware.js";
import { sendSuccess } from "../utils/api-response.js";
import { idParamSchema, listAlertsQuerySchema, snoozeSchema, updateAlertPrefsSchema, type ListAlertsQuery } from "../models/trackedTrade.model.js";
import * as tradeAlertService from "../services/tradeAlert.service.js";
import { createAlertLink } from "../services/telegramAlertLink.service.js";

/** Locked-trade alerts of the authenticated user only. */
const router = Router();
const writes = rateLimit("alert-writes", { windowMs: 60_000, max: 120 });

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
const id = (req: AuthenticatedRequest) => String(req.params.id);

router.use(authMiddleware);

router.get("/", validate(listAlertsQuerySchema, "query"), handle(async (req, res) => sendSuccess(res, await tradeAlertService.list(userId(req), req.query as unknown as ListAlertsQuery), "Trade alerts")));
router.get("/unread-count", handle(async (req, res) => sendSuccess(res, await tradeAlertService.unreadCount(userId(req)), "Unread alerts")));
router.post("/telegram-link", writes, handle(async (req, res) => sendSuccess(res, await createAlertLink(userId(req)), "Telegram link")));
router.post("/read-all", writes, handle(async (req, res) => sendSuccess(res, await tradeAlertService.readAll(userId(req)), "All alerts marked read")));
router.get("/preferences", handle(async (req, res) => sendSuccess(res, await tradeAlertService.getPrefs(userId(req)), "Alert preferences")));
router.put("/preferences", writes, validate(updateAlertPrefsSchema), handle(async (req, res) => sendSuccess(res, await tradeAlertService.updatePrefs(userId(req), req.body), "Alert preferences updated")));
router.post("/channels/test", writes, handle(async (req, res) => sendSuccess(res, await tradeAlertService.testChannels(userId(req)), "Test alert sent")));
router.post("/:id/read", writes, validate(idParamSchema, "params"), handle(async (req, res) => sendSuccess(res, await tradeAlertService.markRead(userId(req), id(req)), "Alert read")));
router.post("/:id/ack", writes, validate(idParamSchema, "params"), handle(async (req, res) => sendSuccess(res, await tradeAlertService.acknowledge(userId(req), id(req)), "Alert acknowledged")));
router.post("/:id/dismiss", writes, validate(idParamSchema, "params"), handle(async (req, res) => sendSuccess(res, await tradeAlertService.dismiss(userId(req), id(req)), "Alert dismissed")));
router.post("/:id/snooze", writes, validate(idParamSchema, "params"), validate(snoozeSchema), handle(async (req, res) => sendSuccess(res, await tradeAlertService.snooze(userId(req), id(req), (req.body as { minutes: number }).minutes), "Alert snoozed")));

export default router;
