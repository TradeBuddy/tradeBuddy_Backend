import type { NextFunction, Request, Response } from "express";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { AppError } from "../utils/errors.js";

class TooManyRequestsError extends AppError {
  constructor(retryAfterSeconds: number) {
    super(`Too many requests - try again in ${retryAfterSeconds}s`, 429, "RATE_LIMITED");
  }
}

/**
 * Per-user fixed-window limiter (in memory - one backend process). Keyed by
 * the authenticated user, falling back to the client IP, and by `name` so
 * separate route groups don't share a budget.
 */
export function rateLimit(name: string, options: { windowMs: number; max: number }) {
  const hits = new Map<string, { windowStart: number; count: number }>();
  return (req: Request, res: Response, next: NextFunction): void => {
    const userId = (req as AuthenticatedRequest).user?.userId;
    const key = `${name}|${userId ?? req.ip ?? "anon"}`;
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || now - entry.windowStart >= options.windowMs) {
      hits.set(key, { windowStart: now, count: 1 });
      if (hits.size > 10_000) hits.delete(hits.keys().next().value!);
      next();
      return;
    }
    entry.count++;
    if (entry.count > options.max) {
      const retryAfter = Math.ceil((entry.windowStart + options.windowMs - now) / 1000);
      res.setHeader("Retry-After", String(retryAfter));
      next(new TooManyRequestsError(retryAfter));
      return;
    }
    next();
  };
}
