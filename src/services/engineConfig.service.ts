import { Prisma } from "@prisma/client";
import { logger } from "../utils/logger.js";
import { BadRequestError, ConflictError, NotFoundError } from "../utils/errors.js";
import * as repo from "../repositories/engineConfig.repository.js";
import {
  AUDIT_ENTITY,
  getEngineConfigDefinition,
  listEngineConfigDefinitions,
  type AuditQueryInput,
  type EngineConfigDefinition,
} from "../models/engineConfig.model.js";

/**
 * Versioned engine configuration (futures engine plan, Phase 0).
 *
 * - A version is created as DRAFT and never edited (DB trigger). Its payload is validated against the key's
 *   registered schema on creation AND again on activation, so a version that no longer fits the current schema
 *   can't be rolled back into production.
 * - Activating archives the previous ACTIVE version in the same transaction; rollback re-activates the most
 *   recently archived one. Every change writes an AdminAuditLog row with before/after.
 * - Readers get the ACTIVE payload, or the registered defaults while none is active. Reads are cached for
 *   CACHE_MS; a change made in this process clears the cache at once, other processes see it within CACHE_MS.
 */

export const CACHE_MS = 10_000;

export interface ActiveConfig<T = unknown> {
  key: string;
  /** null = no version activated yet; `payload` is the registered defaults. */
  version: number | null;
  source: "ACTIVE" | "DEFAULTS";
  payload: T;
}

const cache = new Map<string, { value: ActiveConfig; at: number }>();

export function resetCache(): void {
  cache.clear();
}

function definitionOf(key: string): EngineConfigDefinition {
  const definition = getEngineConfigDefinition(key);
  if (!definition) throw new NotFoundError(`Unknown engine config key "${key}"`);
  return definition;
}

function parsePayload(definition: EngineConfigDefinition, payload: unknown, context: string): Prisma.InputJsonValue {
  const result = definition.schema.safeParse(payload);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join(", ");
    throw new BadRequestError(`${context}: ${issues}`);
  }
  return result.data as Prisma.InputJsonValue;
}

/** The configuration a feature should run with right now. */
export async function getActive<T = unknown>(key: string, now = Date.now()): Promise<ActiveConfig<T>> {
  const definition = definitionOf(key);
  const cached = cache.get(key);
  if (cached && now - cached.at < CACHE_MS) return cached.value as ActiveConfig<T>;
  try {
    const row = await repo.findActiveVersion(repo.client(), key);
    // Parse on read too: defaults fill fields added to the schema after this version was written.
    const value: ActiveConfig = row
      ? { key, version: row.version, source: "ACTIVE", payload: definition.schema.parse(row.payload) }
      : { key, version: null, source: "DEFAULTS", payload: definition.defaults };
    cache.set(key, { value, at: now });
    return value as ActiveConfig<T>;
  } catch (error) {
    // Keep serving the last good value; with none, the defaults. A feature using config is also behind a flag.
    logger.error({ error, key }, "Engine config read failed - serving last known value or defaults");
    return (cached?.value ?? { key, version: null, source: "DEFAULTS", payload: definition.defaults }) as ActiveConfig<T>;
  }
}

export async function listKeys() {
  const active = new Map((await repo.listActiveVersions(repo.client())).map((row) => [row.key, row]));
  return listEngineConfigDefinitions().map((definition) => {
    const row = active.get(definition.key);
    return {
      key: definition.key,
      description: definition.description,
      activeVersion: row?.version ?? null,
      activatedAt: row?.activatedAt ?? null,
      activatedBy: row?.activatedBy ?? null,
      defaults: definition.defaults,
    };
  });
}

export async function listVersions(key: string) {
  definitionOf(key);
  return repo.listVersions(repo.client(), key);
}

export async function createVersion(key: string, payload: unknown, note: string | undefined, actorId: string) {
  const definition = definitionOf(key);
  const data = parsePayload(definition, payload, `Invalid payload for "${key}"`);
  try {
    return await repo.transaction(async (db) => {
      const version = (await repo.maxVersion(db, key)) + 1;
      const row = await repo.createVersion(db, { key, version, payload: data, note: note ?? null, createdBy: actorId });
      await repo.writeAudit(db, {
        actorId, action: "CONFIG_VERSION_CREATED", entityType: AUDIT_ENTITY.CONFIG, entityId: `${key}@${version}`,
        before: null, after: { key, version, payload: data, note: note ?? null },
      });
      return row;
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === "P2002" || error.code === "P2034")) {
      throw new ConflictError(`Another version of "${key}" was created at the same time - try again`);
    }
    throw error;
  }
}

async function activateInTransaction(key: string, pick: (db: repo.Db) => Promise<{ id: string; version: number; payload: unknown; status: string } | null>, action: "CONFIG_ACTIVATED" | "CONFIG_ROLLED_BACK", actorId: string, reason: string) {
  const definition = definitionOf(key);
  const result = await repo.transaction(async (db) => {
    const target = await pick(db);
    if (!target) {
      throw action === "CONFIG_ROLLED_BACK"
        ? new ConflictError(`"${key}" has no previously active version to roll back to`)
        : new NotFoundError(`"${key}" has no such version`);
    }
    if (target.status === "ACTIVE") throw new ConflictError(`"${key}" version ${target.version} is already active`);
    parsePayload(definition, target.payload, `"${key}" version ${target.version} is not valid under the current schema and can't be activated`);
    const current = await repo.findActiveVersion(db, key);
    if (current) await repo.setStatus(db, current.id, { status: "ARCHIVED" });
    const activated = await repo.setStatus(db, target.id, { status: "ACTIVE", activatedAt: new Date(), activatedBy: actorId });
    await repo.writeAudit(db, {
      actorId, action, entityType: AUDIT_ENTITY.CONFIG, entityId: key, reason,
      before: current ? { version: current.version, payload: current.payload as Prisma.InputJsonValue } : { version: null, source: "DEFAULTS" },
      after: { version: activated.version, payload: activated.payload as Prisma.InputJsonValue },
    });
    return { activated, previousVersion: current?.version ?? null };
  });
  cache.delete(key);
  logger.info({ key, version: result.activated.version, previousVersion: result.previousVersion, action, actorId }, "Engine config version activated");
  return result;
}

export function activateVersion(key: string, version: number, actorId: string, reason: string) {
  return activateInTransaction(key, (db) => repo.findVersion(db, key, version), "CONFIG_ACTIVATED", actorId, reason);
}

/** Re-activates the version that was active before the current one. */
export function rollback(key: string, actorId: string, reason: string) {
  return activateInTransaction(key, (db) => repo.findPreviouslyActive(db, key), "CONFIG_ROLLED_BACK", actorId, reason);
}

export function listAuditLog(query: AuditQueryInput) {
  const where: { entityType?: string; entityId?: string } = {};
  if (query.entityType) where.entityType = query.entityType;
  if (query.entityId) where.entityId = query.entityId;
  return repo.listAudit(repo.client(), where, query.limit);
}
