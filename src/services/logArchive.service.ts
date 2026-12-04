import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { istDateKey } from "../utils/marketHours.js";
import { gzLines } from "./snapshotArchive.service.js";
import * as logArchiveRepository from "../repositories/logArchive.repository.js";
import type { ArchivableRow, ArchivableTable } from "../repositories/logArchive.repository.js";

/**
 * Keeps RadarAlert and PredictionChangeLog small: rows older than
 * `dbRetentionDays` move to gzipped JSON-lines files,
 * `<dir>/<Table>/<YYYY>/<firstDay>_<lastDay>.<run>.ndjson.gz` (IST days), one
 * row per line with every column. The app only reads the newest rows of these
 * tables (the alert feed and the "what changed" list), so nothing it shows
 * goes missing.
 *
 * Safety: a batch is deleted from Postgres only after its file is written,
 * re-read and its line count matches - and then only those exact ids. If the
 * process dies between the file and the delete, the next run archives the
 * same rows again; readers de-duplicate by `id`.
 */

const DAY_MS = 86_400_000;
let running = false;

export interface LogArchiveTableResult {
  table: ArchivableTable;
  rowsArchived: number;
  files: string[];
}

export interface LogArchiveRunResult {
  skipped?: "ALREADY_RUNNING";
  tables: LogArchiveTableResult[];
  /** True when every table is below the retention cutoff - nothing left for today. */
  done: boolean;
}

const archiveRoot = () => resolve(env.logArchive.dir);

async function writeBatchFile(path: string, rows: ArchivableRow[]): Promise<void> {
  const lines = Readable.from(rows.map((row) => `${JSON.stringify(row)}\n`));
  await pipeline(lines, createGzip({ level: 9 }), createWriteStream(path));
}

async function countLines(path: string): Promise<number> {
  let count = 0;
  for await (const line of gzLines(path)) if (line) count++;
  return count;
}

/** Writes, verifies and publishes one batch file; returns its final path. */
async function archiveBatch(table: ArchivableTable, rows: ArchivableRow[], runId: string): Promise<string> {
  const firstDay = istDateKey(rows[0].createdAt);
  const lastDay = istDateKey(rows[rows.length - 1].createdAt);
  const folder = join(archiveRoot(), table, firstDay.slice(0, 4));
  await mkdir(folder, { recursive: true });
  const file = join(folder, `${firstDay}_${lastDay}.${runId}.ndjson.gz`);
  const tmp = `${file}.tmp`;
  try {
    await writeBatchFile(tmp, rows);
    const written = await countLines(tmp);
    if (written !== rows.length) throw new Error(`${table} archive check failed: wrote ${written} of ${rows.length} rows`);
    await rename(tmp, file);
    return file;
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

/**
 * One run: for each table, up to `maxBatchesPerRun` batches of `batchSize`
 * oldest rows past the cutoff. `done` is false while a backlog remains, so the
 * daily job (or the CLI) runs again.
 */
export async function runLogArchive(now = new Date()): Promise<LogArchiveRunResult> {
  if (running) return { skipped: "ALREADY_RUNNING", tables: [], done: false };
  running = true;
  try {
    const { dbRetentionDays, batchSize, maxBatchesPerRun } = env.logArchive;
    const cutoff = new Date(now.getTime() - Math.max(1, dbRetentionDays) * DAY_MS);
    const runId = now.getTime().toString(36);
    const tables: LogArchiveTableResult[] = [];
    let done = true;

    for (const table of logArchiveRepository.ARCHIVABLE_TABLES) {
      const result: LogArchiveTableResult = { table, rowsArchived: 0, files: [] };
      tables.push(result);
      for (let batch = 0; batch < maxBatchesPerRun; batch++) {
        const rows = await logArchiveRepository.findOlderThan(table, cutoff, batchSize);
        if (rows.length === 0) break;
        const file = await archiveBatch(table, rows, `${runId}-${batch}`);
        const deleted = await logArchiveRepository.deleteByIds(table, rows.map((row) => row.id));
        result.rowsArchived += rows.length;
        result.files.push(file);
        if (deleted === 0) break; // nothing removed - never loop on the same rows
        if (rows.length < batchSize) break;
        if (batch === maxBatchesPerRun - 1) done = false;
      }
      if (result.rowsArchived > 0) logger.info({ table, rows: result.rowsArchived, files: result.files.length, cutoff }, "Archived old rows to gzipped files");
    }
    return { tables, done };
  } finally {
    running = false;
  }
}

/** Test hook. */
export function resetLogArchiveState(): void {
  running = false;
}
