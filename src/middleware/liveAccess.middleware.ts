import type { NextFunction, Response } from "express";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { BrokerNotConnectedError, UnauthorizedError } from "../utils/errors.js";
import { hasLiveAccess } from "../services/liveAccess.service.js";

/**
 * Must run after authMiddleware. Rejects with 403 BROKER_NOT_CONNECTED when
 * the caller has no usable Upstox connection of their own, so live market
 * data never reaches a user just because somebody else is connected.
 */
export async function requireLiveAccess(
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!req.user) {
      throw new UnauthorizedError("Missing authorization token");
    }

    if (!(await hasLiveAccess(req.user.userId))) {
      throw new BrokerNotConnectedError();
    }

    next();
  } catch (error) {
    next(error);
  }
}
