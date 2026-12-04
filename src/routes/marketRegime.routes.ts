import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware.js";
import { requireLiveAccess } from "../middleware/liveAccess.middleware.js";
import * as marketRegimeController from "../controllers/marketRegime.controller.js";

const router = Router();
router.use(authMiddleware, requireLiveAccess);

router.get("/:symbol", marketRegimeController.getMarketRegime);

export default router;
