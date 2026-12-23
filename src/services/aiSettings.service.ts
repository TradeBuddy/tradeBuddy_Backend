import { z } from "zod";
import { prisma } from "../config/database.js";
import { env } from "../config/env.js";
import { writeAudit } from "../repositories/engineConfig.repository.js";
import { BadRequestError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { decryptSecret, encryptSecret, parseKey } from "../utils/secretBox.js";

/**
 * The AI key, model and role, set by an admin in the panel and kept in the database (key encrypted, never sent back).
 * OPENAI_API_KEY / OPENAI_MODEL in the server's .env are only used while no key is saved here.
 *
 * mode - what the AI second check (aiSignalReview.service.ts) may do:
 *   OFF    - no setup is sent to the AI (explanations a user asks for still work).
 *   SHOW   - its verdict is shown next to the setup; the status is the rules' own.
 *   DECIDE - it can also lower a setup: Ready -> Watch / Avoid. It never raises one.
 */
export const AI_MODES = ["OFF", "SHOW", "DECIDE"] as const;
export type AiMode = (typeof AI_MODES)[number];

export const updateAiSettingsSchema = z.object({
  apiKey: z.string().trim().min(20, "That key looks too short").max(300).regex(/^[\x21-\x7e]+$/, "The key can't contain spaces").optional(),
  model: z.string().trim().regex(/^[A-Za-z0-9][\w.:-]{1,79}$/, "Enter a model name such as gpt-4o-mini").optional(),
  mode: z.enum(AI_MODES).optional(),
  refreshMinutes: z.number().int().min(5).max(120).optional(),
  maxReviewsPerHour: z.number().int().min(1).max(1000).optional(),
}).strict();
export type UpdateAiSettingsInput = z.infer<typeof updateAiSettingsSchema>;

export interface AiSettings {
  apiKey: string;
  source: "ADMIN" | "ENV" | null;
  keyHint: string | null;
  model: string;
  mode: AiMode;
  refreshMinutes: number;
  maxReviewsPerHour: number;
  updatedAt: string | null;
  /** The saved key can't be decrypted (CREDENTIALS_ENCRYPTION_KEY changed) - it has to be entered again. */
  keyUnreadable: boolean;
}
type Row = { apiKeyEnc: string | null; keyHint: string | null; model: string | null; mode: string; refreshMinutes: number; maxReviewsPerHour: number; updatedAt: Date };

const hint = (key: string) => key.slice(-4);

function fromRow(row: Row | null): AiSettings {
  let apiKey = "";
  let source: AiSettings["source"] = null;
  let keyUnreadable = false;
  if (row?.apiKeyEnc) {
    try {
      apiKey = decryptSecret(row.apiKeyEnc, parseKey(env.upstoxAutoLogin.credentialsKey));
      source = "ADMIN";
    } catch {
      keyUnreadable = true;
    }
  } else if (env.openai.apiKey) {
    apiKey = env.openai.apiKey;
    source = "ENV";
  }
  return {
    apiKey, source, keyUnreadable,
    keyHint: source === "ENV" ? hint(apiKey) : row?.keyHint ?? null,
    model: row?.model || env.openai.model,
    mode: AI_MODES.find((m) => m === row?.mode) ?? "OFF",
    refreshMinutes: row?.refreshMinutes ?? 60,
    maxReviewsPerHour: row?.maxReviewsPerHour ?? 20,
    updatedAt: row?.updatedAt.toISOString() ?? null,
  };
}

/** Until loadAiSettings (tests, scripts): the .env key for explanations, and no signal checks. */
let current: AiSettings | null = null;
const listeners = new Set<() => void>();

export function getAiSettings(): AiSettings {
  return current ?? fromRow(null);
}
export function onAiSettingsChanged(listener: () => void): void {
  listeners.add(listener);
}
export async function loadAiSettings(): Promise<void> {
  try {
    current = fromRow(await prisma.aiSettings.findUnique({ where: { id: 1 } }));
    if (current.keyUnreadable) logger.warn("The saved AI key can't be decrypted - enter it again in Admin > AI settings");
  } catch (error) {
    logger.warn({ error }, "AI settings not loaded - the AI signal check stays off");
  }
}

function encryptionKey(): Buffer {
  try {
    return parseKey(env.upstoxAutoLogin.credentialsKey);
  } catch (error) {
    throw new BadRequestError(`Saving the AI key is unavailable: ${(error as Error).message}`);
  }
}

/** What goes in the audit log - never the key itself. */
const auditView = (s: AiSettings) => ({ keySource: s.source, keyHint: s.keyHint, model: s.model, mode: s.mode, refreshMinutes: s.refreshMinutes, maxReviewsPerHour: s.maxReviewsPerHour });

async function save(data: { apiKeyEnc?: string | null; keyHint?: string | null; model?: string; mode?: AiMode; refreshMinutes?: number; maxReviewsPerHour?: number }, action: string, actorId: string): Promise<AiSettings> {
  const next = await prisma.$transaction(async (tx) => {
    const before = fromRow(await tx.aiSettings.findUnique({ where: { id: 1 } }));
    const after = fromRow(await tx.aiSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data }));
    if (after.mode !== "OFF" && !after.apiKey) throw new BadRequestError("Add an API key before turning on the AI signal check");
    await writeAudit(tx, { actorId, action, entityType: "AiSettings", entityId: "1", before: auditView(before), after: auditView(after) });
    return after;
  });
  current = next;
  for (const listener of listeners) listener();
  return next;
}

export function updateAiSettings(input: UpdateAiSettingsInput, actorId: string): Promise<AiSettings> {
  const { apiKey, ...rest } = input;
  return save({ ...rest, ...(apiKey ? { apiKeyEnc: encryptSecret(apiKey, encryptionKey()), keyHint: hint(apiKey) } : {}) }, "AI_SETTINGS_UPDATED", actorId);
}

/** Forgets the saved key and turns the signal check off, so the .env key (if any) isn't silently used for it. */
export function removeAiKey(actorId: string): Promise<AiSettings> {
  return save({ apiKeyEnc: null, keyHint: null, mode: "OFF" }, "AI_KEY_REMOVED", actorId);
}
