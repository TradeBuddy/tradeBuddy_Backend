import { Router, type NextFunction, type Response } from "express";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { authMiddleware } from "../middleware/auth.middleware.js";
import { adminMiddleware } from "../middleware/admin.middleware.js";
import { validate } from "../middleware/validation.middleware.js";
import { sendSuccess } from "../utils/api-response.js";
import {
  activateConfigVersionSchema,
  auditQuerySchema,
  configKeyParamsSchema,
  configVersionParamsSchema,
  createConfigVersionSchema,
  featureFlagParamsSchema,
  setFeatureFlagSchema,
  type ActivateConfigVersionInput,
  type AuditQueryInput,
  type CreateConfigVersionInput,
  type FeatureFlagKey,
  type SetFeatureFlagInput,
} from "../models/engineConfig.model.js";
import * as engineConfig from "../services/engineConfig.service.js";
import * as featureFlags from "../services/featureFlags.service.js";

/** /api/v1/admin/engine - versioned engine config, feature flags and their audit log. Admins only. */
const router = Router();
router.use(authMiddleware, adminMiddleware);

const handle =
  (fn: (req: AuthenticatedRequest, res: Response) => Promise<unknown>) =>
  async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      await fn(req, res);
    } catch (error) {
      next(error);
    }
  };
const actor = (req: AuthenticatedRequest) => req.user!.userId;
const keyOf = (req: AuthenticatedRequest) => String(req.params.key);

// --- config ------------------------------------------------------------------------------------------------------
router.get("/config", handle(async (_req, res) => sendSuccess(res, await engineConfig.listKeys(), "Engine config keys")));
router.get("/config/:key/active", validate(configKeyParamsSchema, "params"), handle(async (req, res) =>
  sendSuccess(res, await engineConfig.getActive(keyOf(req)), "Active configuration")));
router.get("/config/:key/versions", validate(configKeyParamsSchema, "params"), handle(async (req, res) =>
  sendSuccess(res, await engineConfig.listVersions(keyOf(req)), "Configuration versions")));
router.post("/config/:key/versions", validate(configKeyParamsSchema, "params"), validate(createConfigVersionSchema), handle(async (req, res) => {
  const body = req.body as CreateConfigVersionInput;
  sendSuccess(res, await engineConfig.createVersion(keyOf(req), body.payload, body.note, actor(req)), "Configuration version created (DRAFT)", 201);
}));
router.post("/config/:key/versions/:version/activate", validate(configVersionParamsSchema, "params"), validate(activateConfigVersionSchema), handle(async (req, res) => {
  const { version } = req.params as unknown as { version: number };
  const { reason } = req.body as ActivateConfigVersionInput;
  sendSuccess(res, await engineConfig.activateVersion(keyOf(req), Number(version), actor(req), reason), "Configuration version activated");
}));
router.post("/config/:key/rollback", validate(configKeyParamsSchema, "params"), validate(activateConfigVersionSchema), handle(async (req, res) => {
  const { reason } = req.body as ActivateConfigVersionInput;
  sendSuccess(res, await engineConfig.rollback(keyOf(req), actor(req), reason), "Configuration rolled back");
}));

// --- feature flags -----------------------------------------------------------------------------------------------
router.get("/flags", handle(async (_req, res) => sendSuccess(res, await featureFlags.list(), "Feature flags")));
router.put("/flags/:key", validate(featureFlagParamsSchema, "params"), validate(setFeatureFlagSchema), handle(async (req, res) => {
  const { enabled, reason } = req.body as SetFeatureFlagInput;
  sendSuccess(res, await featureFlags.setFlag(keyOf(req) as FeatureFlagKey, enabled, actor(req), reason), "Feature flag updated");
}));

// --- audit -------------------------------------------------------------------------------------------------------
router.get("/audit", validate(auditQuerySchema, "query"), handle(async (req, res) =>
  sendSuccess(res, await engineConfig.listAuditLog(req.query as unknown as AuditQueryInput), "Admin audit log")));

export default router;
