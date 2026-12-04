import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware.js";
import { requireLiveAccess } from "../middleware/liveAccess.middleware.js";
import { requireFeature } from "../middleware/subscription.middleware.js";
import * as marketController from "../controllers/market.controller.js";

const router = Router();

// Live prices come from the shared feed, so each caller must have their own
// connected Upstox account - see liveAccess.service.ts.
// Market data powers the signed-in dashboard. Enforce access on the API as
// well as in the client so a direct request cannot bypass plan selection.
router.use(authMiddleware, requireFeature("RADAR"), requireLiveAccess);

router.get("/", marketController.getAllMarketData);
router.get("/dashboard", marketController.getDashboardMarketData);
router.get("/:symbol", marketController.getMarketData);

export default router;
