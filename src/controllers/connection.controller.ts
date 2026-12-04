import type { NextFunction, Request, Response } from "express";
import { sendSuccess } from "../utils/api-response.js";
import type { AuthenticatedRequest } from "../types/common.types.js";
import type { OAuthCallbackQuery, UpstoxAccessTokenWebhookInput, UpstoxAppInput, UpstoxAutoLoginCredentialsInput } from "../models/connection.model.js";
import * as connectionService from "../services/connection.service.js";
import * as autoLoginService from "../services/upstoxAutoLogin.service.js";
import * as upstoxAppService from "../services/upstoxApp.service.js";
import * as liveAccessService from "../services/liveAccess.service.js";
import * as centralAccounts from "../services/centralAccounts.service.js";
import { isCentralSlot, type CentralSlot } from "../repositories/centralAccount.repository.js";
import { BadRequestError } from "../utils/errors.js";
import { env } from "../config/env.js";

const ADMIN_RETURN_PATH = "/admin";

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
  // Upstox redirects the browser here directly (not an XHR from the SPA), so
  // this must end in a redirect back to the frontend. Only admins connect
  // Upstox (the central account every user's live data runs on), so both
  // outcomes land on the admin console.
  try {
    const { code, state } = req.query as unknown as OAuthCallbackQuery & { state?: string };

    if (!state) {
      throw new BadRequestError("Missing OAuth state parameter");
    }

    await connectionService.handleCallback(code, state);

    return res.redirect(`${env.frontendUrl}${ADMIN_RETURN_PATH}?upstox=connected`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to connect broker";
    return res.redirect(`${env.frontendUrl}${ADMIN_RETURN_PATH}?upstox_error=${encodeURIComponent(message)}`);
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

/** Whether live market data is on for this user, and whether it comes from the central account or their own. */
export async function getLiveDataStatus(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const status = await liveAccessService.getLiveDataStatus(req.user!.userId);
    return sendSuccess(res, status, "Live data status fetched successfully");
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

// ---- The three central Upstox accounts (admin only) - see centralAccounts.service.ts.

function slotParam(req: Request): CentralSlot {
  const slot = Number(req.params.slot);
  if (!isCentralSlot(slot)) throw new BadRequestError("Central account must be 1, 2 or 3");
  return slot;
}

export const listCentralAccounts = autoLoginHandler(() => centralAccounts.listSlots(), "Central accounts fetched");
export const getCentralLoginUrl = autoLoginHandler(
  (req) => centralAccounts.getSlotLoginUrl(req.user!.userId, slotParam(req)),
  "Login URL generated successfully"
);
export const disconnectCentralAccount = autoLoginHandler((req) => centralAccounts.disconnectSlot(slotParam(req)), "Central account disconnected");
export const saveCentralApp = autoLoginHandler(
  (req) => centralAccounts.saveSlotApp(slotParam(req), req.body as UpstoxAppInput),
  "Central account Upstox app saved"
);
export const removeCentralApp = autoLoginHandler((req) => centralAccounts.removeSlotApp(slotParam(req)), "Central account Upstox app removed");
