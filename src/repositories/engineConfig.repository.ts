import { Prisma, type PrismaClient } from "@prisma/client";
import { prisma } from "../config/database.js";

/**
 * Engine config versions, feature flags and the admin audit log. Functions take `db` - the client or a transaction -
 * so activation (archive the old ACTIVE, activate the new one, write the audit row) is one atomic step.
 */
export type Db = PrismaClient | Prisma.TransactionClient;

export function transaction<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  return prisma.$transaction((tx) => fn(tx), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
export const client = (): Db => prisma;

// --- config versions ---------------------------------------------------------------------------------------------

export function findActiveVersion(db: Db, key: string) {
  return db.engineConfigVersion.findFirst({ where: { key, status: "ACTIVE" } });
}
export function findVersion(db: Db, key: string, version: number) {
  return db.engineConfigVersion.findUnique({ where: { key_version: { key, version } } });
}
export function listVersions(db: Db, key: string) {
  return db.engineConfigVersion.findMany({ where: { key }, orderBy: { version: "desc" } });
}
export function listActiveVersions(db: Db) {
  return db.engineConfigVersion.findMany({ where: { status: "ACTIVE" } });
}
export async function maxVersion(db: Db, key: string): Promise<number> {
  const row = await db.engineConfigVersion.aggregate({ where: { key }, _max: { version: true } });
  return row._max.version ?? 0;
}
/** The most recently de-activated version - the rollback target. */
export function findPreviouslyActive(db: Db, key: string) {
  return db.engineConfigVersion.findFirst({
    where: { key, status: "ARCHIVED", activatedAt: { not: null } },
    orderBy: { activatedAt: "desc" },
  });
}
export function createVersion(db: Db, data: { key: string; version: number; payload: Prisma.InputJsonValue; note?: string | null; createdBy?: string | null }) {
  return db.engineConfigVersion.create({ data });
}
export function setStatus(db: Db, id: string, data: { status: "ACTIVE" | "ARCHIVED"; activatedAt?: Date; activatedBy?: string | null }) {
  return db.engineConfigVersion.update({ where: { id }, data });
}

// --- feature flags -----------------------------------------------------------------------------------------------

export function listFlags(db: Db) {
  return db.featureFlag.findMany();
}
export function findFlag(db: Db, key: string) {
  return db.featureFlag.findUnique({ where: { key } });
}
export function upsertFlag(db: Db, key: string, data: { enabled: boolean; note?: string | null; updatedBy?: string | null }) {
  return db.featureFlag.upsert({ where: { key }, create: { key, ...data }, update: data });
}

// --- audit -------------------------------------------------------------------------------------------------------

export function writeAudit(db: Db, data: {
  actorId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  before?: Prisma.InputJsonValue | null;
  after?: Prisma.InputJsonValue | null;
  reason?: string | null;
}) {
  const json = (value: Prisma.InputJsonValue | null | undefined) => (value === null ? Prisma.DbNull : value);
  return db.adminAuditLog.create({ data: { ...data, before: json(data.before), after: json(data.after) } });
}
export function listAudit(db: Db, where: { entityType?: string; entityId?: string }, limit: number) {
  return db.adminAuditLog.findMany({ where, orderBy: { createdAt: "desc" }, take: limit });
}
