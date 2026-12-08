import type { NextFunction, Response } from "express";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { verifyAuthToken } from "../utils/jwt.js";
import { UnauthorizedError } from "../utils/errors.js";
import { touch } from "../services/activity.service.js";
import { isSessionRevoked } from "../services/sessionRevocation.js";

/** Shown when a session predates a password change (reset or change) - the panel sends the user to sign in again. */
export const SESSION_REVOKED_MESSAGE = "Your password was changed - please sign in again";

export async function authMiddleware(
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader?.startsWith("Bearer ")) {
      throw new UnauthorizedError("Missing authorization token");
    }

    const token = authHeader.slice("Bearer ".length);
    const payload = verifyAuthToken(token);
    if (await isSessionRevoked(payload.userId, payload.iat)) throw new UnauthorizedError(SESSION_REVOKED_MESSAGE);

    req.user = { userId: payload.userId, email: payload.email, role: payload.role };
    touch(payload.userId); // last-seen for the admin live panel's active/inactive dot

    next();
  } catch (error) {
    next(error);
  }
}

export async function optionalAuthMiddleware(
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith("Bearer ")) {
      const token = authHeader.slice("Bearer ".length);
      const payload = verifyAuthToken(token);
      // A session from before a password change counts as signed out.
      if (!(await isSessionRevoked(payload.userId, payload.iat))) req.user = { userId: payload.userId, email: payload.email, role: payload.role };
    }
    next();
  } catch {
    // Optional auth silently proceeds if invalid or missing token
    next();
  }
}

