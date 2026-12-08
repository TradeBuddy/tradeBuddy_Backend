import { Router } from "express";
import { validate } from "../middleware/validation.middleware.js";
import {
  changePasswordSchema,
  forgotPasswordSchema,
  loginSchema,
  pinLoginSchema,
  registerSchema,
  resetCheckSchema,
  resetPasswordSchema,
  setPinSchema,
  updatePreferencesSchema,
} from "../models/auth.model.js";
import { rateLimit } from "../middleware/rateLimit.middleware.js";
import { authMiddleware } from "../middleware/auth.middleware.js";
import * as authController from "../controllers/auth.controller.js";

const router = Router();

// Per client IP (these are signed out). Per-account email limits are in passwordReset.service.ts.
const forgotLimit = rateLimit("auth-forgot-password", { windowMs: 15 * 60_000, max: 5 });
const resetLimit = rateLimit("auth-reset-password", { windowMs: 15 * 60_000, max: 20 });
const changeLimit = rateLimit("auth-change-password", { windowMs: 15 * 60_000, max: 10 });
// PIN guesses are also capped per account (5 wrong in a row lock it for 15 minutes) - see pin.service.ts.
const pinLoginLimit = rateLimit("auth-login-pin", { windowMs: 15 * 60_000, max: 30 });
const setPinLimit = rateLimit("auth-set-pin", { windowMs: 15 * 60_000, max: 15 });

router.post("/register", validate(registerSchema), authController.register);
router.post("/login", validate(loginSchema), authController.login);
router.post("/login/pin", pinLoginLimit, validate(pinLoginSchema), authController.loginWithPin);
router.post("/refresh", authController.refresh);
router.post("/forgot-password", forgotLimit, validate(forgotPasswordSchema), authController.forgotPassword);
router.post("/reset-password/check", resetLimit, validate(resetCheckSchema), authController.checkResetToken);
router.post("/reset-password", resetLimit, validate(resetPasswordSchema), authController.resetPassword);
router.post("/change-password", authMiddleware, changeLimit, validate(changePasswordSchema), authController.changePassword);
router.patch("/preferences", authMiddleware, validate(updatePreferencesSchema), authController.updatePreferences);
router.get("/preferences", authMiddleware, authController.getPreferences);
router.post("/acknowledge-risk", authMiddleware, authController.acknowledgeRisk);
router.get("/pin", authMiddleware, authController.getPinStatus);
router.post("/pin", authMiddleware, setPinLimit, validate(setPinSchema), authController.setPin);

export default router;
