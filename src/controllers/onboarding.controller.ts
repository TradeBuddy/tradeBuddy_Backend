import type { NextFunction, Response } from "express";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { sendSuccess } from "../utils/api-response.js";
import * as onboardingService from "../services/onboarding.service.js";

export async function getState(req: AuthenticatedRequest, res: Response, next: NextFunction) { try { return sendSuccess(res, await onboardingService.getState(req.user!.userId), "Onboarding state fetched"); } catch (error) { next(error); return; } }
export async function getStrategies(_req: AuthenticatedRequest, res: Response, next: NextFunction) { try { return sendSuccess(res, await onboardingService.getStrategies(), "Onboarding strategies fetched"); } catch (error) { next(error); return; } }
export async function start(req: AuthenticatedRequest, res: Response, next: NextFunction) { try { return sendSuccess(res, await onboardingService.start(req.user!.userId), "Onboarding started"); } catch (error) { next(error); return; } }
export async function skip(req: AuthenticatedRequest, res: Response, next: NextFunction) { try { return sendSuccess(res, await onboardingService.skip(req.user!.userId), "Onboarding skipped"); } catch (error) { next(error); return; } }
export async function completeSettings(req: AuthenticatedRequest, res: Response, next: NextFunction) { try { return sendSuccess(res, await onboardingService.completeSettings(req.user!.userId), "Onboarding completed"); } catch (error) { next(error); return; } }
