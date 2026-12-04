import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware.js";
import * as onboardingController from "../controllers/onboarding.controller.js";

const router = Router();
router.use(authMiddleware);
router.get("/status", onboardingController.getState);
router.get("/strategies", onboardingController.getStrategies);
router.post("/start", onboardingController.start);
router.post("/skip", onboardingController.skip);
router.post("/settings/complete", onboardingController.completeSettings);
export default router;
