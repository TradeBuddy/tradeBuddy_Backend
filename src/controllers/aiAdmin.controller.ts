import type { NextFunction, Response } from "express";
import { removeAiKey, updateAiSettings, type UpdateAiSettingsInput } from "../services/aiSettings.service.js";
import { aiAdminView } from "../services/aiSignalReview.service.js";
import { generateLlmResponse } from "../services/llmProvider.service.js";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { sendSuccess } from "../utils/api-response.js";

/** Admin > AI settings: the key (write-only), the model, and what the AI may do to a signal. */
const handle = (fn: (req: AuthenticatedRequest) => Promise<{ data: unknown; message: string }>) =>
  async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { data, message } = await fn(req);
      sendSuccess(res, data, message);
    } catch (error) {
      next(error);
    }
  };

export const getAi = handle(async () => ({ data: await aiAdminView(), message: "AI settings" }));

export const saveAi = handle(async (req) => {
  await updateAiSettings(req.body as UpdateAiSettingsInput, req.user!.userId);
  return { data: await aiAdminView(), message: "AI settings saved" };
});

export const deleteAiKey = handle(async (req) => {
  await removeAiKey(req.user!.userId);
  return { data: await aiAdminView(), message: "AI key removed" };
});

/** One tiny real request with the saved key and model. */
export const testAi = handle(async () => {
  const started = Date.now();
  await generateLlmResponse("Reply with the single word OK.", [{ role: "user", content: "Are you there?" }], 20, { timeoutMs: 20_000 });
  return { data: { ok: true, ms: Date.now() - started }, message: "The AI answered" };
});
