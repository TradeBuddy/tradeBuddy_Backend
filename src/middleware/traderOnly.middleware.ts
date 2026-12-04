import type { NextFunction, Request, Response } from "express";
import { verifyAuthToken } from "../utils/jwt.js";
import { ForbiddenError } from "../utils/errors.js";

export const ADMIN_TRADER_BLOCK_MESSAGE = "Admin accounts use the admin console - trading features are for trader accounts only";

/**
 * Admin accounts run the platform; they don't trade on it. Mounted in front of every trader-facing router, this
 * refuses requests made with an ADMIN token. Requests without a (valid) token pass straight through, so each
 * router's own auth - and its public endpoints, like the plan list - behave exactly as before.
 */
export function traderOnlyMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return next();
  let role: string | undefined;
  try {
    role = verifyAuthToken(header.slice("Bearer ".length)).role;
  } catch {
    return next();
  }
  next(role === "ADMIN" ? new ForbiddenError(ADMIN_TRADER_BLOCK_MESSAGE) : undefined);
}
