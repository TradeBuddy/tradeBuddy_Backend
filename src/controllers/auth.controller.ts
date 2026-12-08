import type { NextFunction, Request, Response } from "express";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { sendSuccess } from "../utils/api-response.js";
import { AppError, UnauthorizedError } from "../utils/errors.js";
import { env } from "../config/env.js";
import { mailConfigured } from "../services/mail.service.js";
import type { LoginInput, RegisterInput, UpdatePreferencesInput } from "../models/auth.model.js";
import * as authService from "../services/auth.service.js";
import * as passwordReset from "../services/passwordReset.service.js";
import * as registrationOtp from "../services/registrationOtp.service.js";
import * as pinService from "../services/pin.service.js";
import { logger } from "../utils/logger.js";

/** Step 1: sends the WhatsApp code. No account yet - 202 with what the code screen needs. */
export async function register(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await registrationOtp.startRegistration(req.body as RegisterInput);
    return sendSuccess(res, result, "We've sent a verification code to your WhatsApp", 202);
  } catch (error) {
    next(error);
    return;
  }
}

/** Step 2: the right code creates the account and signs in (201, same shape as login). */
export async function verifyRegistration(req: Request, res: Response, next: NextFunction) {
  try {
    const { verificationId, code } = req.body as { verificationId: string; code: string };
    const result = await registrationOtp.verifyRegistration(verificationId, code);
    return sendSuccess(res, result, "Registered successfully", 201);
  } catch (error) {
    next(error);
    return;
  }
}

export async function resendRegistrationCode(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await registrationOtp.resendRegistrationCode((req.body as { verificationId: string }).verificationId);
    return sendSuccess(res, result, "We've sent a new code to your WhatsApp");
  } catch (error) {
    next(error);
    return;
  }
}

export async function login(req: Request, res: Response, next: NextFunction) {
  try {
    const input = req.body as LoginInput;
    const result = await authService.login(input);

    if ("pinRequired" in result) return sendSuccess(res, result, "Enter your PIN to finish signing in");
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

/** Always the same answer, and quickly: the lookup and email happen after responding, so timing can't tell who is registered. */
export function forgotPassword(req: Request, res: Response, next: NextFunction) {
  // Without email there is nothing to send. Saying so is the same for every address, so it gives nobody away.
  if (env.isProduction && !mailConfigured()) {
    next(new AppError("Password reset by email isn't available right now. Please contact support.", 503, "MAIL_NOT_CONFIGURED"));
    return;
  }
  const { email } = req.body as { email: string };
  void passwordReset.requestPasswordReset(email).catch((error) => logger.error({ error }, "Password reset request failed"));
  return sendSuccess(res, null, passwordReset.FORGOT_PASSWORD_MESSAGE, 202);
}

export async function checkResetToken(req: Request, res: Response, next: NextFunction) {
  try {
    return sendSuccess(res, await passwordReset.checkResetToken((req.body as { token: string }).token), "Reset link checked");
  } catch (error) {
    next(error);
    return;
  }
}

export async function resetPassword(req: Request, res: Response, next: NextFunction) {
  try {
    const { token, password } = req.body as { token: string; password: string };
    await passwordReset.resetPassword(token, password);
    return sendSuccess(res, null, "Your password has been reset. Sign in with the new password.");
  } catch (error) {
    next(error);
    return;
  }
}

export async function changePassword(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const { currentPassword, newPassword } = req.body as { currentPassword: string; newPassword: string };
    return sendSuccess(res, await passwordReset.changePassword(req.user!.userId, currentPassword, newPassword), "Password changed");
  } catch (error) {
    next(error);
    return;
  }
}

/** Step 2 of signing in for an account with a PIN. */
export async function loginWithPin(req: Request, res: Response, next: NextFunction) {
  try {
    const { pinToken, pin } = req.body as { pinToken: string; pin: string };
    return sendSuccess(res, await pinService.completePinLogin(pinToken, pin), "Logged in successfully");
  } catch (error) {
    next(error);
    return;
  }
}

export async function getPinStatus(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    return sendSuccess(res, await pinService.pinStatus(req.user!.userId), "PIN status");
  } catch (error) {
    next(error);
    return;
  }
}

export async function setPin(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const { pin, currentPin } = req.body as { pin: string; currentPin?: string };
    const status = await pinService.setPin(req.user!.userId, pin, currentPin);
    return sendSuccess(res, status, currentPin ? "PIN changed" : "PIN set");
  } catch (error) {
    next(error);
    return;
  }
}
