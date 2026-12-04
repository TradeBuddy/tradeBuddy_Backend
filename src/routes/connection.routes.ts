import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware.js";
import { adminMiddleware } from "../middleware/admin.middleware.js";
import { validate } from "../middleware/validation.middleware.js";
import {
  upstoxAccessTokenWebhookSchema,
  upstoxAppSchema,
  upstoxAutoLoginCredentialsSchema,
  upstoxAutoLoginEnabledSchema,
} from "../models/connection.model.js";
import * as connectionController from "../controllers/connection.controller.js";

const router = Router();

router.get("/callback", connectionController.handleCallback);

// Upstox's Access Token Request webhook - per Upstox's own docs, this
// endpoint "should not require authentication," so it must stay above the
// authMiddleware gate below, same as the OAuth callback above it.
router.post(
  "/upstox/webhook",
  validate(upstoxAccessTokenWebhookSchema),
  connectionController.handleAccessTokenWebhook
);

router.use(authMiddleware);
router.get("/login-url", connectionController.getLoginUrl);
router.get("/status", connectionController.getStatus);
router.delete("/", connectionController.disconnect);

// The user's own Upstox API app (upstoxApp.service.ts): Upstox "Indie" apps
// only let their creator sign in, so each user can bring one. Saved = their
// logins and token requests go through it; removed = the server's app.
router.get("/upstox/app", connectionController.getUpstoxApp);
router.put("/upstox/app", validate(upstoxAppSchema), connectionController.saveUpstoxApp);
router.delete("/upstox/app", connectionController.deleteUpstoxApp);

// Morning Upstox login over Telegram (upstoxAutoLogin.service.ts): save the
// login mobile + PIN (stored encrypted), then link a Telegram chat via the
// returned t.me link; the bot asks for the OTP every trading morning.
router.get("/upstox/auto-login", connectionController.getAutoLogin);
router.put("/upstox/auto-login", validate(upstoxAutoLoginCredentialsSchema), connectionController.saveAutoLogin);
router.patch("/upstox/auto-login", validate(upstoxAutoLoginEnabledSchema), connectionController.setAutoLoginEnabled);
router.post("/upstox/auto-login/telegram-link", connectionController.createAutoLoginTelegramLink);
router.delete("/upstox/auto-login", connectionController.deleteAutoLogin);

// Manual trigger for the 08:00/08:30/08:45/09:00 IST scheduled Access Token
// Request job - admin-only, for on-demand verification against the real
// Upstox sandbox (see connection.controller.ts's runTokenRequestScheduler).
router.post(
  "/upstox/run-token-request-scheduler",
  adminMiddleware,
  connectionController.runTokenRequestScheduler
);

export default router;
