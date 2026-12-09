import type { NextFunction, Response } from "express";
import { z } from "zod";
import { sendSuccess } from "../utils/api-response.js";
import { ConflictError } from "../utils/errors.js";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { adminLifecycleAction, strategyRecoveryViews } from "../services/shadowTrack.service.js";

/** V2.3 AP-08 administrator recovery workflow for auto-pilot strategies (suspension -> shadow -> review -> approval). */
export const lifecycleActionSchema = z.object({
  action: z.enum(["SUSPEND", "START_SHADOW", "SUBMIT_REVIEW", "APPROVE", "REJECT", "REACTIVATE"]),
  /** Why - recorded with the transition. */
  note: z.string().trim().min(5).max(500),
  /** APPROVE / REACTIVATE: the exact version being approved, e.g. "v1". */
  approvedVersion: z.string().regex(/^v\d+$/).optional(),
  /** SUBMIT_REVIEW: the administrator's confirmation that the current market regime suits the strategy. */
  regimeSuitable: z.boolean().optional(),
});

export async function listStrategyLifecycles(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const regime = req.query.regimeSuitable === "true" ? true : req.query.regimeSuitable === "false" ? false : null;
    return sendSuccess(res, await strategyRecoveryViews(regime), "Auto-pilot strategy lifecycles fetched");
  } catch (error) {
    next(error);
    return;
  }
}

export async function applyStrategyLifecycleAction(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const body = req.body as z.infer<typeof lifecycleActionSchema>;
    const result = await adminLifecycleAction({ strategyId: String(req.params.strategyId).toUpperCase(), action: body.action, adminId: req.user!.userId, note: body.note, approvedVersion: body.approvedVersion, regimeSuitable: body.regimeSuitable });
    if (!result.ok) throw new ConflictError(result.assessment ? `${result.error}` : result.error);
    return sendSuccess(res, result, `Strategy moved to ${result.to}`);
  } catch (error) {
    next(error);
    return;
  }
}
