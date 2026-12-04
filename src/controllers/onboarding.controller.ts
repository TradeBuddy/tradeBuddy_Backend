import type { NextFunction, Response } from "express";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { sendSuccess } from "../utils/api-response.js";
import { BadRequestError } from "../utils/errors.js";
import * as onboardingService from "../services/onboarding.service.js";

export async function getState(req: AuthenticatedRequest, res: Response, next: NextFunction) { try { return sendSuccess(res, await onboardingService.getState(req.user!.userId), "Onboarding state fetched"); } catch (error) { next(error); return; } }
export async function getStrategies(_req: AuthenticatedRequest, res: Response, next: NextFunction) { try { return sendSuccess(res, await onboardingService.getStrategies(), "Onboarding strategies fetched"); } catch (error) { next(error); return; } }
/** Starting setup means accepting the Terms of Use and Privacy Policy - the client sends the version it showed. */
export async function start(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const termsVersion = (req.body as { termsVersion?: unknown } | undefined)?.termsVersion;
    if (typeof termsVersion !== "string" || !/^[\w.-]{1,32}$/.test(termsVersion)) {
      throw new BadRequestError("Please accept the Terms of Use and Privacy Policy to continue.");
    }
    return sendSuccess(res, await onboardingService.start(req.user!.userId, termsVersion), "Onboarding started");
  } catch (error) { next(error); return; }
}
export async function skip(req: AuthenticatedRequest, res: Response, next: NextFunction) { try { return sendSuccess(res, await onboardingService.skip(req.user!.userId), "Onboarding skipped"); } catch (error) { next(error); return; } }
export async function completeSettings(req: AuthenticatedRequest, res: Response, next: NextFunction) { try { return sendSuccess(res, await onboardingService.completeSettings(req.user!.userId), "Onboarding completed"); } catch (error) { next(error); return; } }
