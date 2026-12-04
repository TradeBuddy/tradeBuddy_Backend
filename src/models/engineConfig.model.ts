import { z } from "zod";
import type { ZodTypeAny } from "zod";

/**
 * Engine configuration and feature flags (futures engine plan, Phase 0). A config key is usable only once it is
 * registered here with a payload schema and defaults - unknown keys are rejected, so a typo can't create a
 * configuration nothing reads.
 */

export interface EngineConfigDefinition<T extends ZodTypeAny = ZodTypeAny> {
  key: string;
  description: string;
  schema: T;
  /** Used while no version has been activated. Must pass `schema`. */
  defaults: z.infer<T>;
}

const definitions = new Map<string, EngineConfigDefinition>();

/** Registers a config key. Throws on a duplicate key or on defaults that fail their own schema. */
export function registerEngineConfig<T extends ZodTypeAny>(definition: EngineConfigDefinition<T>): EngineConfigDefinition<T> {
  if (!/^[a-z][a-z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/.test(definition.key)) {
    throw new Error(`Engine config key "${definition.key}" must be dotted lower camel case, e.g. "futures.analytics"`);
  }
  if (definitions.has(definition.key)) throw new Error(`Engine config key "${definition.key}" is already registered`);
  const parsed = definition.schema.safeParse(definition.defaults);
  if (!parsed.success) throw new Error(`Defaults for "${definition.key}" fail their schema: ${parsed.error.message}`);
  definitions.set(definition.key, definition);
  return definition;
}

export function getEngineConfigDefinition(key: string): EngineConfigDefinition | undefined {
  return definitions.get(key);
}

export function listEngineConfigDefinitions(): EngineConfigDefinition[] {
  return [...definitions.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/** Test-only: removes a registration so a test can register its own key. */
export function unregisterEngineConfig(key: string): void {
  definitions.delete(key);
}

// --- feature flags -----------------------------------------------------------------------------------------------

export const FEATURE_FLAGS = {
  FUTURES_ENABLED: "Futures module master switch - every other Futures feature also requires this",
  FUTURES_MARKET_DATA_ENABLED: "Futures contract discovery, live data and history collection",
  FUTURES_RADAR_ENABLED: "Futures Opportunity Radar",
  FUTURES_PREDICTION_ENABLED: "Futures predictions (BUY / SELL / NO TRADE)",
  FUTURES_PAPER_TRADING_ENABLED: "Futures paper account, orders and positions",
  FUTURES_BACKTEST_ENABLED: "Futures backtesting and walk-forward validation",
  FUTURES_ML_ENABLED: "Futures machine-learning models (shadow mode until approved)",
  FUTURES_HEDGING_ENABLED: "Hedged futures strategies (future + option legs)",
  FUTURES_ROLLOVER_ENABLED: "Futures rollover analysis and reminders",
  FUTURES_BEST_RADAR_ENABLED: "Shadow Best Radar (admin-only research view: frozen best rules applied to the live radar, never READY)",
  FUTURES_EXIT_ADVISOR_ENABLED: "Futures exit advice for open paper and Upstox positions (read-only advice; never places or closes orders)",
  FUTURES_LIVE_TRADING_ENABLED: "Live order placement - LOCKED OFF: no live execution exists in this build",
} as const;

export type FeatureFlagKey = keyof typeof FEATURE_FLAGS;
export const featureFlagKeys = Object.keys(FEATURE_FLAGS) as FeatureFlagKey[];
/** The module master: every other Futures flag is effective only while this one is. */
export const MASTER_FLAG: FeatureFlagKey = "FUTURES_ENABLED";
/** Flags that can't be turned on by any env value or admin action in this build. */
export const LOCKED_FLAGS: ReadonlySet<FeatureFlagKey> = new Set<FeatureFlagKey>(["FUTURES_LIVE_TRADING_ENABLED"]);

// --- request schemas ---------------------------------------------------------------------------------------------

const reason = z.string().trim().min(3, "Give a reason (at least 3 characters)").max(500);

export const configKeyParamsSchema = z.object({ key: z.string().min(1).max(100) });
export const configVersionParamsSchema = z.object({ key: z.string().min(1).max(100), version: z.coerce.number().int().positive() });

export const createConfigVersionSchema = z.object({
  payload: z.unknown().refine((value) => value !== undefined, "payload is required"),
  note: z.string().trim().max(500).optional(),
});
export type CreateConfigVersionInput = z.infer<typeof createConfigVersionSchema>;

export const activateConfigVersionSchema = z.object({ reason });
export type ActivateConfigVersionInput = z.infer<typeof activateConfigVersionSchema>;

export const featureFlagParamsSchema = z.object({ key: z.enum(featureFlagKeys as [FeatureFlagKey, ...FeatureFlagKey[]]) });
export const setFeatureFlagSchema = z.object({ enabled: z.boolean(), reason });
export type SetFeatureFlagInput = z.infer<typeof setFeatureFlagSchema>;

export const auditQuerySchema = z.object({
  entityType: z.string().max(100).optional(),
  entityId: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type AuditQueryInput = z.infer<typeof auditQuerySchema>;

export const AUDIT_ENTITY = { CONFIG: "ENGINE_CONFIG", FLAG: "FEATURE_FLAG" } as const;
