import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { BadRequestError } from "../utils/errors.js";
import * as repo from "../repositories/engineConfig.repository.js";
import { AUDIT_ENTITY, FEATURE_FLAGS, LOCKED_FLAGS, MASTER_FLAG, featureFlagKeys, type FeatureFlagKey } from "../models/engineConfig.model.js";

/**
 * Two-key feature switches for the Futures module. A feature is on only when ALL of these hold:
 *  - its env switch (env.featureMasters - a deploy-level kill switch, default off),
 *  - its FeatureFlag row (admin-controlled at runtime, default off),
 *  - for every flag except the master itself: FUTURES_ENABLED is on by the same two keys,
 *  - it is not a locked flag (FUTURES_LIVE_TRADING_ENABLED is always off in this build).
 * Fails closed: if the flags can't be read, the feature is off.
 *
 * DB flags are cached for CACHE_MS; a change made in this process clears the cache at once.
 */

export const CACHE_MS = 10_000;

let cache: { flags: Map<string, boolean>; at: number } | null = null;

export function resetCache(): void {
  cache = null;
}

const envOf = (flag: FeatureFlagKey): boolean => env.featureMasters[flag];

async function dbFlags(now: number): Promise<Map<string, boolean>> {
  if (cache && now - cache.at < CACHE_MS) return cache.flags;
  const flags = new Map((await repo.listFlags(repo.client())).map((row) => [row.key, row.enabled]));
  cache = { flags, at: now };
  return flags;
}

function effectiveFrom(flag: FeatureFlagKey, db: Map<string, boolean>): boolean {
  if (LOCKED_FLAGS.has(flag)) return false;
  const own = envOf(flag) && db.get(flag) === true;
  if (flag === MASTER_FLAG) return own;
  return own && envOf(MASTER_FLAG) && db.get(MASTER_FLAG) === true;
}

export async function isEnabled(flag: FeatureFlagKey, now = Date.now()): Promise<boolean> {
  if (LOCKED_FLAGS.has(flag)) return false;
  // Env switches first: with either env key off nothing is read from the database.
  if (!envOf(flag) || !envOf(MASTER_FLAG)) return false;
  try {
    return effectiveFrom(flag, await dbFlags(now));
  } catch (error) {
    logger.error({ error, flag }, "Feature flag read failed - treating the feature as OFF");
    return false;
  }
}

export interface FeatureFlagStatus {
  key: FeatureFlagKey;
  description: string;
  /** Deploy-level switch (env variable of the same name). */
  envMaster: boolean;
  /** Admin switch (FeatureFlag row). */
  adminEnabled: boolean;
  /** Can't be turned on in this build. */
  locked: boolean;
  /** What the code sees: both switches on, the module master on, and not locked. */
  effective: boolean;
  note: string | null;
  updatedBy: string | null;
  updatedAt: Date | null;
}

export async function list(): Promise<FeatureFlagStatus[]> {
  const rows = await repo.listFlags(repo.client());
  const db = new Map(rows.map((row) => [row.key, row.enabled]));
  const byKey = new Map(rows.map((row) => [row.key, row]));
  return featureFlagKeys.map((key) => {
    const row = byKey.get(key);
    return {
      key,
      description: FEATURE_FLAGS[key],
      envMaster: envOf(key),
      adminEnabled: row?.enabled ?? false,
      locked: LOCKED_FLAGS.has(key),
      effective: effectiveFrom(key, db),
      note: row?.note ?? null,
      updatedBy: row?.updatedBy ?? null,
      updatedAt: row?.updatedAt ?? null,
    };
  });
}

/** Sets the admin half of a flag. A no-op (same value) changes nothing and writes no audit row. */
export async function setFlag(key: FeatureFlagKey, enabled: boolean, actorId: string, reason: string): Promise<FeatureFlagStatus> {
  if (enabled && LOCKED_FLAGS.has(key)) {
    throw new BadRequestError(`${key} is locked off: live execution does not exist in this build and needs a separately approved release`);
  }
  await repo.transaction(async (db) => {
    const wasEnabled = (await repo.findFlag(db, key))?.enabled ?? false;
    if (wasEnabled === enabled) return;
    await repo.upsertFlag(db, key, { enabled, note: reason, updatedBy: actorId });
    await repo.writeAudit(db, {
      actorId, action: "FLAG_CHANGED", entityType: AUDIT_ENTITY.FLAG, entityId: key, reason,
      before: { enabled: wasEnabled }, after: { enabled },
    });
  });
  resetCache();
  logger.info({ flag: key, enabled, actorId, envMaster: envOf(key) }, "Feature flag changed");
  return (await list()).find((flag) => flag.key === key)!;
}
