import { Router } from "express";
import * as adminController from "../controllers/admin.controller.js";
import * as whatsappAdmin from "../controllers/whatsappAdmin.controller.js";
import * as aiAdmin from "../controllers/aiAdmin.controller.js";
import * as autoPilotLifecycle from "../controllers/autoPilotLifecycle.controller.js";
import { authMiddleware } from "../middleware/auth.middleware.js";
import { adminMiddleware } from "../middleware/admin.middleware.js";
import { validate } from "../middleware/validation.middleware.js";
import { applyFeatureWeightSchema, runBacktestSchema, runIndicatorValidationSchema, runOiValidationSchema, setSafeModeSchema, updateStrategyConfigSchema, validateStrategiesSchema } from "../models/adminConfig.model.js";
import { updateAiSettingsSchema } from "../services/aiSettings.service.js";
import { listSnapshotsQuerySchema, updateSnapshotOutcomeSchema } from "../models/opportunitySnapshot.model.js";

const router = Router();

// Require authenticated session for all admin endpoints
router.use(authMiddleware);
router.use(adminMiddleware);

// PRD §28: Admin Strategy Configuration APIs
router.get("/config", adminController.getConfig);
router.put("/config", validate(updateStrategyConfigSchema), adminController.updateConfig);
router.post("/config/reset", adminController.resetConfig);

// PRD §26: Historical Opportunity Snapshots & Outcome Tracking
router.get("/snapshots", validate(listSnapshotsQuerySchema, "query"), adminController.listSnapshots);
router.get("/snapshots/:id", adminController.getSnapshotDetails);
router.put("/snapshots/:id/outcome", validate(updateSnapshotOutcomeSchema), adminController.updateSnapshotOutcome);
router.post("/snapshots/:id/evaluate", adminController.evaluateSnapshot);
router.post("/snapshots/evaluate-batch", adminController.evaluateBatchSnapshots);

// PRD §27: Admin Performance Metrics & Analytics
router.get("/analytics/performance", adminController.getPerformanceMetrics);

// The WhatsApp account that sends sign-up codes (whatsapp-web.js): state, QR code to link it, reconnect, unlink.
router.get("/whatsapp", whatsappAdmin.getWhatsAppStatus);
router.post("/whatsapp/restart", whatsappAdmin.restartWhatsApp);
router.post("/whatsapp/relink", whatsappAdmin.relinkWhatsApp);

// AI: key, model and what it may do to a signal (aiSettings.service.ts). The key is never returned.
router.get("/ai", aiAdmin.getAi);
router.put("/ai", validate(updateAiSettingsSchema), aiAdmin.saveAi);
router.delete("/ai/key", aiAdmin.deleteAiKey);
router.post("/ai/test", aiAdmin.testAi);

// Live user-management panel (admin CCTV).
router.get("/users/live", adminController.getLiveUsers);

// V2.3 AP-08: auto-pilot strategy lifecycle - suspension, shadow testing, recovery review, approval, reactivation.
router.get("/autopilot/strategies", autoPilotLifecycle.listStrategyLifecycles);
router.post("/autopilot/strategies/:strategyId/lifecycle", validate(autoPilotLifecycle.lifecycleActionSchema), autoPilotLifecycle.applyStrategyLifecycleAction);

// Signal board: radar + TradingView indicators + auto-pilot buy checks per symbol.
router.get("/signals", adminController.getSignalBoard);
// Run the strategy backtest now (background) and store the verdicts auto-pilot buys through.
router.post("/strategy-verdicts/run", adminController.runStrategyVerdicts);
router.get("/strategy-verdicts/run", adminController.getStrategyVerdictRun);
router.get("/users/:id", adminController.getUserDetail);

// Rulebook Parts 69-76: backtesting, model drift, safe mode
router.post("/backtest", validate(runBacktestSchema), adminController.runBacktest);
router.post("/backtest/validate", validate(validateStrategiesSchema), adminController.validateStrategies);
router.get("/model-health", adminController.getModelHealth);
router.get("/safe-mode", adminController.getSafeMode);
router.post("/safe-mode", validate(setSafeModeSchema), adminController.setSafeMode);

// RAG: preview what QuantPilot.AI retrieves for a question
router.get("/knowledge/search", adminController.searchKnowledge);

// OI validation and gated feature weights (audit §§29-33)
router.post("/oi-validation", validate(runOiValidationSchema), adminController.runOiValidation);
router.post("/indicator-validation", validate(runIndicatorValidationSchema), adminController.runIndicatorValidation);
router.get("/feature-weights", adminController.getFeatureWeights);
router.get("/system-health", adminController.getSystemHealth);
router.post("/feature-weights", validate(applyFeatureWeightSchema), adminController.applyFeatureWeight);

export default router;
