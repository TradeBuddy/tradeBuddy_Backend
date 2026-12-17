import { Router } from "express";
import { authMiddleware, optionalAuthMiddleware } from "../middleware/auth.middleware.js";
import { requireLiveAccess } from "../middleware/liveAccess.middleware.js";
import { requireFeature } from "../middleware/subscription.middleware.js";
import { validate } from "../middleware/validation.middleware.js";
import * as radarController from "../controllers/radar.controller.js";
import { signalHistoryQuerySchema } from "../models/opportunitySnapshot.model.js";
import { timeframeQuerySchema } from "../models/radar.model.js";
import { radarSelectionSchema } from "../models/radarSelection.model.js";

const router = Router();

// Live radar output is derived from the shared feed, so it needs the caller's
// own connected Upstox account. /alerts is stored history and stays as it was.
// Premium (subscription) first, then the broker check - so an expired user is told to renew, not to reconnect.
const liveAccess = [authMiddleware, requireFeature("RADAR"), requireLiveAccess];
const premium = [authMiddleware, requireFeature("RADAR")];

router.get("/top-opportunities", ...liveAccess, radarController.getTopOpportunities);
router.get("/summary", ...liveAccess, radarController.getTopOpportunities);
router.post("/scan", ...liveAccess, radarController.triggerScan);
router.get("/alerts", optionalAuthMiddleware, radarController.getAlerts);
router.get("/payoff-curve", ...liveAccess, radarController.getPayoffCurve);
router.get("/changes", ...premium, radarController.getChanges);
// Stored history (with paper results), not live output - signed-in users, no broker connection needed.
router.get("/history", authMiddleware, validate(signalHistoryQuerySchema, "query"), radarController.getHistory);

// The stock picker's list and each user's own selection of it - per user, no broker connection needed.
router.get("/universe", authMiddleware, radarController.getUniverse);
router.get("/selection", authMiddleware, radarController.getSelection);
router.put("/selection", authMiddleware, validate(radarSelectionSchema), radarController.saveSelection);

// Read from stored candles (the live price only marks a developing bar), so no broker connection is needed.
// Static trader-type config the Configurations page labels its cards with - settings stay open without a subscription.
router.get("/timeframes/profiles", authMiddleware, radarController.getTimeframeProfiles);
// INDICATOR-mode suggestions (5-minute indicator read per index) - stored candles + live bars.
router.get("/indicator-signals", ...premium, radarController.getIndicatorSignals);
// Live option prices from the shared feed: the caller's own Upstox connection is required, like the rest of the live radar.
router.get("/auto-signals", ...liveAccess, radarController.getAutoSignals);
router.get("/real-money", authMiddleware, radarController.getRealMoney);
router.get("/timeframes/:symbol", ...premium, validate(timeframeQuerySchema, "query"), radarController.getTimeframes);

export default router;
