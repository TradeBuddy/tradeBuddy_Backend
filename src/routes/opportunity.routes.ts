import { Router } from "express";
import * as opportunityController from "../controllers/opportunity.controller.js";
import { authMiddleware } from "../middleware/auth.middleware.js";
import { requireLiveAccess } from "../middleware/liveAccess.middleware.js";
import { requireFeature } from "../middleware/subscription.middleware.js";
import { validate } from "../middleware/validation.middleware.js";
import {
  chatOpportunitySchema,
  explainOpportunitySchema,
} from "../models/strategy.model.js";

const router = Router();
router.use(authMiddleware, requireFeature("OPPORTUNITY_ANALYSIS"), requireLiveAccess);

router.get("/:symbol", opportunityController.getOpportunity);
router.post(
  "/chat",
  validate(chatOpportunitySchema),
  opportunityController.chatOpportunityHandler,
);
router.post(
  "/:symbol/explain",
  validate(explainOpportunitySchema),
  opportunityController.explainOpportunityHandler,
);

export default router;
