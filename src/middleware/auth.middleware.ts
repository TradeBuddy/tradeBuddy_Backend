import type { NextFunction, Response } from "express";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { verifyAuthToken } from "../utils/jwt.js";
import { UnauthorizedError } from "../utils/errors.js";
import { touch } from "../services/activity.service.js";

export function authMiddleware(
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction
): void {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader?.startsWith("Bearer ")) {
      throw new UnauthorizedError("Missing authorization token");
    }

    const token = authHeader.slice("Bearer ".length);
    const payload = verifyAuthToken(token);

    req.user = { userId: payload.userId, email: payload.email, role: payload.role };
    touch(payload.userId); // last-seen for the admin live panel's active/inactive dot

    next();
  } catch (error) {
    next(error);
  }
}

export function optionalAuthMiddleware(
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction
): void {
  try {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith("Bearer ")) {
      const token = authHeader.slice("Bearer ".length);
      const payload = verifyAuthToken(token);
      req.user = { userId: payload.userId, email: payload.email, role: payload.role };
    }
    next();
  } catch {
    // Optional auth silently proceeds if invalid or missing token
    next();
  }
}

