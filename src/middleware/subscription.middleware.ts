import type { NextFunction, Response } from "express";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { SubscriptionRequiredError, UnauthorizedError } from "../utils/errors.js";
import { canUse, getAccess } from "../services/subscription/subscription.service.js";
import type { FeatureKey } from "../services/subscription/periods.js";

/**
 * Premium gate - runs after authMiddleware. Passes when subscriptions aren't enforced (SUBSCRIPTIONS_ENFORCED), for
 * admins, and for users whose current plan includes `feature`; otherwise 402 SUBSCRIPTION_REQUIRED. Subscription
 * access never touches trading-risk controls - those still run after this, unchanged.
 */
export function requireFeature(feature: FeatureKey) {
  return async (req: AuthenticatedRequest, _res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.user) throw new UnauthorizedError("Missing authorization token");
      if (await canUse(req.user, feature)) return next();
      const access = await getAccess(req.user.userId);
      throw new SubscriptionRequiredError(feature, access.status === "EXPIRED", access.endedFrom === "TRIAL");
    } catch (error) {
      next(error);
    }
  };
}
