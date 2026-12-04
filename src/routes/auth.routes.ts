import { Router } from "express";
import { validate } from "../middleware/validation.middleware.js";
import { loginSchema, registerSchema, updatePreferencesSchema } from "../models/auth.model.js";
import { authMiddleware } from "../middleware/auth.middleware.js";
import * as authController from "../controllers/auth.controller.js";

const router = Router();

router.post("/register", validate(registerSchema), authController.register);
router.post("/login", validate(loginSchema), authController.login);
router.post("/refresh", authController.refresh);
router.patch("/preferences", authMiddleware, validate(updatePreferencesSchema), authController.updatePreferences);
router.get("/preferences", authMiddleware, authController.getPreferences);
router.post("/acknowledge-risk", authMiddleware, authController.acknowledgeRisk);

export default router;
