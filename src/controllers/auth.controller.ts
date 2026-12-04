import type { NextFunction, Request, Response } from "express";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { sendSuccess } from "../utils/api-response.js";
import { UnauthorizedError } from "../utils/errors.js";
import type { LoginInput, RegisterInput, UpdatePreferencesInput } from "../models/auth.model.js";
import * as authService from "../services/auth.service.js";

export async function register(req: Request, res: Response, next: NextFunction) {
  try {
    const input = req.body as RegisterInput;
    const result = await authService.register(input);

    return sendSuccess(res, result, "Registered successfully", 201);
  } catch (error) {
    next(error);
    return;
  }
}

export async function login(req: Request, res: Response, next: NextFunction) {
  try {
    const input = req.body as LoginInput;
    const result = await authService.login(input);

    return sendSuccess(res, result, "Logged in successfully");
  } catch (error) {
    next(error);
    return;
  }
}

export async function updatePreferences(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const result = await authService.updatePreferences(req.user!.userId, req.body as UpdatePreferencesInput);
    return sendSuccess(res, result, "Preferences updated successfully");
  } catch (error) {
    next(error);
    return;
  }
}

export async function getPreferences(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    return sendSuccess(res, await authService.getPreferences(req.user!.userId), "Preferences fetched successfully");
  } catch (error) {
    next(error);
    return;
  }
}

export async function acknowledgeRisk(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const result = await authService.acknowledgeRisk(req.user!.userId);
    return sendSuccess(res, result, "Risk disclaimer acknowledged");
  } catch (error) {
    next(error);
    return;
  }
}

export async function refresh(req: Request, res: Response, next: NextFunction) {
  try {
    const { refreshToken } = req.body;

    if (!refreshToken) {
      throw new UnauthorizedError("Refresh token is required");
    }

    const result = await authService.refreshAuthToken(refreshToken);

    return sendSuccess(res, result, "Token refreshed successfully");
  } catch (error) {
    next(error);
    return;
  }
}
