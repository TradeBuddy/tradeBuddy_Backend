import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware.js";
import { validate } from "../middleware/validation.middleware.js";
import { rateLimit } from "../middleware/rateLimit.middleware.js";
import { requireFeature } from "../middleware/subscription.middleware.js";
import * as trackedTradeController from "../controllers/trackedTrade.controller.js";
import { closeTradeSchema, enterTradeSchema, exitTradeSchema, idParamSchema, legFillSchema, legIndexParamSchema, listTradesQuerySchema, lockTradeSchema, pageQuerySchema, rollTradeSchema, tradeRulesSchema } from "../models/trackedTrade.model.js";

const router = Router();

// Writes and the engine-backed comparison run real work - budgeted per user.
const writes = rateLimit("trade-writes", { windowMs: 60_000, max: 30 });
const engine = rateLimit("trade-engine", { windowMs: 60_000, max: 12 });
const previews = rateLimit("trade-previews", { windowMs: 60_000, max: 120 });

router.use(authMiddleware);
// Subscriptions gate opening NEW positions (and the engine's comparisons). Managing an existing one - entries, exits,
// pause, archive, reconcile, its alerts and history - always works, even after a subscription ends.
const premium = requireFeature("TRADE_TRACKING");

router.get("/", validate(listTradesQuerySchema, "query"), trackedTradeController.listTrades);
router.post("/", premium, engine, validate(lockTradeSchema), trackedTradeController.openTrade);
router.post("/lock", premium, engine, validate(lockTradeSchema), trackedTradeController.lockTrade);
router.get("/outcomes", trackedTradeController.getOutcomes);
router.get("/pnl", trackedTradeController.getPnl);
router.get("/eod-report", trackedTradeController.getEodReport);
router.get("/eod-report/calendar", trackedTradeController.getEodCalendar);

router.get("/:id", validate(idParamSchema, "params"), trackedTradeController.getTrade);
router.get("/:id/history", validate(idParamSchema, "params"), validate(pageQuerySchema, "query"), trackedTradeController.getHistory);
router.get("/:id/compare", premium, engine, validate(idParamSchema, "params"), trackedTradeController.compareTrade);
// After a close: reads the last shared radar scan only - no evaluation runs, so the lighter budget.
router.get("/:id/next", premium, previews, validate(idParamSchema, "params"), trackedTradeController.nextSetups);
router.post("/:id/pause", writes, validate(idParamSchema, "params"), trackedTradeController.pauseTrade);
router.post("/:id/resume", writes, validate(idParamSchema, "params"), trackedTradeController.resumeTrade);
// Previews recompute on every edit in the dialog - a looser budget, and they never write.
router.post("/:id/enter/preview", previews, validate(idParamSchema, "params"), validate(enterTradeSchema), trackedTradeController.previewEnter);
router.post("/:id/exit/preview", previews, validate(idParamSchema, "params"), validate(exitTradeSchema), trackedTradeController.previewExit);
router.post("/:id/enter", writes, validate(idParamSchema, "params"), validate(enterTradeSchema), trackedTradeController.enterTrade);
router.post("/:id/exit", writes, validate(idParamSchema, "params"), validate(exitTradeSchema), trackedTradeController.exitTrade);
router.post("/:id/legs/:index/fill", writes, validate(legIndexParamSchema, "params"), validate(legFillSchema), trackedTradeController.recordLegFill);
router.post("/:id/archive", writes, validate(idParamSchema, "params"), validate(closeTradeSchema.optional()), trackedTradeController.archiveTrade);
router.post("/:id/roll", premium, writes, validate(idParamSchema, "params"), validate(rollTradeSchema), trackedTradeController.rollTrade);
router.post("/:id/reconcile", engine, validate(idParamSchema, "params"), trackedTradeController.reconcileTrade);
router.patch("/:id/rules", writes, validate(idParamSchema, "params"), validate(tradeRulesSchema), trackedTradeController.updateRules);
router.post("/:id/close", writes, validate(idParamSchema, "params"), validate(closeTradeSchema), trackedTradeController.closeTrade);

export default router;
