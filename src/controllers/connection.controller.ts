import type { NextFunction, Request, Response } from "express";
import { sendSuccess } from "../utils/api-response.js";
import type { AuthenticatedRequest } from "../types/common.types.js";
import type { OAuthCallbackQuery, UpstoxAccessTokenWebhookInput, UpstoxAppInput, UpstoxAutoLoginCredentialsInput } from "../models/connection.model.js";
import * as connectionService from "../services/connection.service.js";
import * as autoLoginService from "../services/upstoxAutoLogin.service.js";
import * as upstoxAppService from "../services/upstoxApp.service.js";
import { BadRequestError } from "../utils/errors.js";
import { env } from "../config/env.js";

const UPSTOX_ONBOARDING_PATH = "/onboarding/upstox";

export async function getLoginUrl(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const result = await connectionService.getLoginUrl(req.user!.userId);
    return sendSuccess(res, result, "Login URL generated successfully");
  } catch (error) {
    next(error);
    return;
  }
}

export async function handleCallback(req: Request, res: Response, _next: NextFunction) {
  // Upstox redirects the user's browser here directly (not an XHR from the
  // SPA), so this must end in a redirect back to the frontend - returning
  // JSON leaves the user stranded on the API's own origin/port.
  try {
    const { code, state } = req.query as unknown as OAuthCallbackQuery & { state?: string };

    if (!state) {
      throw new BadRequestError("Missing OAuth state parameter");
    }

    await connectionService.handleCallback(code, state);

    return res.redirect(`${env.frontendUrl}${UPSTOX_ONBOARDING_PATH}?connected=1`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to connect broker";
    return res.redirect(
      `${env.frontendUrl}${UPSTOX_ONBOARDING_PATH}?error=${encodeURIComponent(message)}`
    );
  }
}

export async function getStatus(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const status = await connectionService.getStatus(req.user!.userId);
    return sendSuccess(res, status, "Connection status fetched successfully");
  } catch (error) {
    next(error);
    return;
  }
}

export async function disconnect(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    await connectionService.disconnect(req.user!.userId);
    return sendSuccess(res, null, "Broker disconnected successfully");
  } catch (error) {
    next(error);
    return;
  }
}

/**
 * Upstox's Access Token Request webhook - see connection.service.ts's
 * handleAccessTokenWebhookEvent for the actual logic. Deliberately
 * unauthenticated (Upstox's own docs require that) and never puts the
 * access token anywhere in the response - only ever a bare
 * success/failure acknowledgement, per Upstox's "return a plain string or
 * a JSON object" requirement.
 */
export async function handleAccessTokenWebhook(req: Request, res: Response, next: NextFunction) {
  try {
    await connectionService.handleAccessTokenWebhookEvent(req.body as UpstoxAccessTokenWebhookInput);
    return sendSuccess(res, { received: true }, "Webhook processed successfully");
  } catch (error) {
    next(error);
    return;
  }
}

/**
 * Manual trigger for the 08:00/08:30/08:45/09:00 IST scheduled requester -
 * admin-only, and exists specifically so this can be exercised on demand
 * against the real Upstox sandbox without waiting for a real clock tick.
 * Accepts an optional `now` override in the body for the same reason the
 * service function itself takes one - deterministic, repeatable manual QA.
 */
export async function runTokenRequestScheduler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const overrideNow = typeof req.body?.now === "string" ? new Date(req.body.now) : undefined;
    const summary = await connectionService.runScheduledTokenRequests(overrideNow);
    return sendSuccess(res, summary, "Scheduled token request run completed");
  } catch (error) {
    next(error);
    return;
  }
}

// ---- Morning Upstox login over Telegram - see upstoxAutoLogin.service.ts.

function autoLoginHandler(run: (req: AuthenticatedRequest) => Promise<unknown>, message: string) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      return sendSuccess(res, await run(req), message);
    } catch (error) {
      next(error);
      return;
    }
  };
}

export const getAutoLogin = autoLoginHandler((req) => autoLoginService.getStatus(req.user!.userId), "Auto-login status fetched");
export const saveAutoLogin = autoLoginHandler(
  (req) => autoLoginService.saveCredentials(req.user!.userId, req.body as UpstoxAutoLoginCredentialsInput),
  "Auto-login credentials saved"
);
export const setAutoLoginEnabled = autoLoginHandler(
  (req) => autoLoginService.setEnabled(req.user!.userId, (req.body as { enabled: boolean }).enabled),
  "Auto-login updated"
);
export const createAutoLoginTelegramLink = autoLoginHandler(
  (req) => autoLoginService.createTelegramLink(req.user!.userId),
  "Telegram link created"
);
export const deleteAutoLogin = autoLoginHandler(async (req) => {
  await autoLoginService.removeCredentials(req.user!.userId);
  return null;
}, "Auto-login removed");

// ---- The user's own Upstox API app - see upstoxApp.service.ts.

export const getUpstoxApp = autoLoginHandler((req) => upstoxAppService.getStatus(req.user!.userId), "Upstox app fetched");
export const saveUpstoxApp = autoLoginHandler(
  (req) => upstoxAppService.saveApp(req.user!.userId, req.body as UpstoxAppInput),
  "Upstox app saved"
);
export const deleteUpstoxApp = autoLoginHandler((req) => upstoxAppService.removeApp(req.user!.userId), "Upstox app removed");
