import type { NextFunction, Response } from "express";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { ForbiddenError, UnauthorizedError } from "../utils/errors.js";

export function adminMiddleware(
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction
): void {
  try {
    if (!req.user) {
      throw new UnauthorizedError("Authentication required");
    }

    if (req.user.role !== "ADMIN") {
      throw new ForbiddenError("Admin privileges required for this action");
    }

    next();
  } catch (error) {
    next(error);
  }
}
