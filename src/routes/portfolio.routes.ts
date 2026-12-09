import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware.js";
import * as portfolioController from "../controllers/portfolio.controller.js";

const router = Router();

router.use(authMiddleware);

router.get("/positions", portfolioController.getPositions);
router.get("/holdings", portfolioController.getHoldings);
router.get("/orders", portfolioController.getOrders);
router.get("/funds", portfolioController.getFunds);
router.get("/risk", portfolioController.getRisk);

export default router;
