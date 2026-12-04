import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";

/**
 * Append-only history tables the app only ever reads "newest N" from - old
 * rows can move to gzipped files without any feature losing data it shows.
 * See logArchive.service.ts.
 */
export const ARCHIVABLE_TABLES = ["RadarAlert", "PredictionChangeLog"] as const;
export type ArchivableTable = (typeof ARCHIVABLE_TABLES)[number];

export interface ArchivableRow {
  id: string;
  createdAt: Date;
  [column: string]: unknown;
}

/** Oldest rows first, every column - one batch for the archive file. */
export async function findOlderThan(table: ArchivableTable, cutoff: Date, take: number): Promise<ArchivableRow[]> {
  const args = {
    where: { createdAt: { lt: cutoff } },
    orderBy: [{ createdAt: "asc" as const }, { id: "asc" as const }],
    take,
  };
  try {
    return table === "RadarAlert" ? await prisma.radarAlert.findMany(args) : await prisma.predictionChangeLog.findMany(args);
  } catch (error) {
    logger.error({ error, table }, "Failed to read rows for the log archive");
    throw new DatabaseError(`Failed to read ${table} rows for archiving`);
  }
}

/** Ids per DELETE - well under Postgres's 32767 bind-parameter limit. */
const DELETE_CHUNK = 5_000;

/** Deletes exactly these rows (the ones just written and verified in a file). */
export async function deleteByIds(table: ArchivableTable, ids: string[]): Promise<number> {
  let deleted = 0;
  try {
    for (let i = 0; i < ids.length; i += DELETE_CHUNK) {
      const where = { id: { in: ids.slice(i, i + DELETE_CHUNK) } };
      const result = table === "RadarAlert" ? await prisma.radarAlert.deleteMany({ where }) : await prisma.predictionChangeLog.deleteMany({ where });
      deleted += result.count;
    }
    return deleted;
  } catch (error) {
    logger.error({ error, table, deleted }, "Failed to delete archived rows");
    throw new DatabaseError(`Failed to delete archived ${table} rows`);
  }
}
