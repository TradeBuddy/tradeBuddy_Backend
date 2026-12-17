import { createWriteStream } from "node:fs";
import { mkdir, statfs } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";

/**
 * Keeps the database from filling the disk (2026-12-10). Daily at 17:00, and every few hundred requests during a backfill:
 *   - measures the space the database really uses (file size minus free / dead space inside the Candle table, via
 *     pgstattuple when available - a plain VACUUM frees space for reuse without shrinking the files) and the free disk;
 *   - above `maxSizeGb`, moves the OLDEST months of intraday (1-minute / 5-minute) option, futures and stock candles
 *     out of Postgres into gzipped JSON-lines files (storage/candle-archive/<interval>/<YYYY-MM>-<TYPE>-<ts>.jsonl.gz),
 *     month by month, until under `targetSizeGb`; then VACUUM FULL when the disk has room for the rewrite, else a plain
 *     VACUUM (the freed space is reused by new rows);
 *   - prunes daily-capture progress rows older than 30 days (finished work only).
 * Nothing is deleted before its file is fully written. Index / VIX candles and daily-or-longer candles are never archived.
 * Other big tables already have their own archive jobs (MarketSnapshot: snapshotArchive, logs: logArchive).
 */

const GB = 1024 ** 3;
const cfg = () => env.storageGuard;

export interface GuardReport {
  dbSizeGb: number;
  /** Space really used: file size minus reusable free / dead space inside the Candle table. */
  usedGb: number;
  freeDiskGb: number | null;
  archivedMonths: string[];
  archivedRows: number;
  compacted: boolean;
  warnings: string[];
}

const round = (n: number) => Math.round(n * 100) / 100;

export async function databaseSizeBytes(): Promise<number> {
  const [row] = await prisma.$queryRaw<Array<{ size: bigint }>>`SELECT pg_database_size(current_database()) AS size`;
  return Number(row.size);
}

let pgstattuple: boolean | null = null;

/** Free + dead bytes inside the Candle table (reusable without growing the files); 0 when pgstattuple is unavailable. */
async function candleReusableBytes(): Promise<number> {
  if (pgstattuple === null) {
    try {
      await prisma.$executeRawUnsafe("CREATE EXTENSION IF NOT EXISTS pgstattuple");
      pgstattuple = true;
    } catch (error) {
      pgstattuple = false;
      logger.warn({ error: (error as Error).message }, "pgstattuple unavailable - storage guard measures file size only");
    }
  }
  if (!pgstattuple) return 0;
  const [row] = await prisma.$queryRaw<Array<{ free: number; dead: bigint }>>`SELECT approx_free_space AS free, dead_tuple_len AS dead FROM pgstattuple_approx('"Candle"'::regclass)`;
  return Number(row.free) + Number(row.dead);
}

/** Database size, the space really used, and the free disk - for the guard and the status command. */
export async function storageUsage(): Promise<{ fileGb: number; usedGb: number; freeDiskGb: number | null }> {
  const size = await databaseSizeBytes();
  const reusable = await candleReusableBytes();
  const free = await freeDiskBytes(".");
  return { fileGb: round(size / GB), usedGb: round((size - reusable) / GB), freeDiskGb: free === null ? null : round(free / GB) };
}

async function candleTableBytes(): Promise<{ bytes: number; rows: number }> {
  const [row] = await prisma.$queryRaw<Array<{ bytes: bigint; rows: bigint }>>`
    SELECT pg_total_relation_size('"Candle"') AS bytes, GREATEST(reltuples, 0)::bigint AS rows FROM pg_class WHERE oid = '"Candle"'::regclass`;
  return { bytes: Number(row.bytes), rows: Number(row.rows) };
}

export async function freeDiskBytes(path = "."): Promise<number | null> {
  try {
    const s = await statfs(path);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

type ArchivableType = "OPTION" | "FUTURE" | "EQUITY";
const ARCHIVE_INTERVALS = ["1minute", "5minute"];

/** Months holding intraday option / futures / stock candles, oldest first: [{ month: "2024-10", type: "OPTION", interval: "1minute", rows }]. */
async function oldestIntradayMonths(): Promise<Array<{ month: string; type: ArchivableType; interval: string; rows: number }>> {
  const rows = await prisma.$queryRaw<Array<{ month: string; type: ArchivableType; interval: string; rows: bigint }>>`
    SELECT to_char(c.timestamp AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') AS month, i."instrumentType"::text AS type, c.interval, count(*) AS rows
    FROM "Candle" c JOIN "Instrument" i ON i.id = c."instrumentId"
    WHERE c.interval IN ('1minute', '5minute') AND i."instrumentType" IN ('OPTION', 'FUTURE', 'EQUITY')
    GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`;
  return rows.filter((r) => ARCHIVE_INTERVALS.includes(r.interval)).map((r) => ({ month: r.month, type: r.type, interval: r.interval, rows: Number(r.rows) }));
}

/** Writes one month of one type + interval to its gzipped file, then deletes exactly those rows. Returns rows moved. */
async function archiveMonth(month: string, type: ArchivableType, interval: string): Promise<number> {
  const dir = resolve(cfg().archiveDir, interval);
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${month}-${type}-${Date.now()}.jsonl.gz`);
  const from = new Date(`${month}-01T00:00:00+05:30`);
  const [y, m] = month.split("-").map(Number);
  const to = new Date(`${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}-01T00:00:00+05:30`);
  // Only rows that existed when the export started - a candle written meanwhile is never deleted unarchived.
  const startedAt = new Date();
  const where = { interval, timestamp: { gte: from, lt: to }, createdAt: { lte: startedAt }, instrument: { instrumentType: type } };
  let exported = 0;
  async function* lines() {
    let cursor: string | undefined;
    for (;;) {
      const batch = await prisma.candle.findMany({
        where, orderBy: { id: "asc" }, take: 20_000, ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        include: { instrument: { select: { instrumentKey: true, symbol: true, underlyingSymbol: true, expiry: true, strike: true, optionType: true } } },
      });
      if (batch.length === 0) return;
      for (const c of batch) {
        exported++;
        yield `${JSON.stringify({
          key: c.instrument.instrumentKey, symbol: c.instrument.symbol, underlying: c.instrument.underlyingSymbol, expiry: c.instrument.expiry, strike: c.instrument.strike,
          optionType: c.instrument.optionType, interval: c.interval, t: c.timestamp, o: c.open, h: c.high, l: c.low, c: c.close, v: c.volume.toString(), oi: c.openInterest?.toString() ?? null,
        })}\n`;
      }
      cursor = batch[batch.length - 1].id;
    }
  }
  await pipeline(Readable.from(lines()), createGzip(), createWriteStream(file));
  const deleted = (await prisma.candle.deleteMany({ where })).count;
  if (deleted !== exported) logger.warn({ month, type, interval, exported, deleted }, "Archived and deleted candle counts differ");
  logger.info({ month, type, interval, rows: deleted, file }, "Archived intraday candles out of the database");
  return deleted;
}

export async function runStorageGuard(): Promise<GuardReport> {
  const warnings: string[] = [];
  const size = await databaseSizeBytes();
  const used = size - (await candleReusableBytes());
  const free = await freeDiskBytes(".");
  const report: GuardReport = { dbSizeGb: round(size / GB), usedGb: round(used / GB), freeDiskGb: free === null ? null : round(free / GB), archivedMonths: [], archivedRows: 0, compacted: false, warnings };

  if (free !== null && free < cfg().minFreeDiskGb * GB) warnings.push(`Only ${round(free / GB)} GB free on disk (minimum ${cfg().minFreeDiskGb} GB) - free space or move storage/ archives off this disk`);

  if (used > cfg().maxSizeGb * GB) {
    const { bytes, rows } = await candleTableBytes();
    const perRow = rows > 0 ? Math.max(bytes - (size - used), bytes * 0.3) / rows : 340;
    let toFree = used - cfg().targetSizeGb * GB;
    for (const { month, type, interval, rows: monthRows } of await oldestIntradayMonths()) {
      if (toFree <= 0) break;
      report.archivedRows += await archiveMonth(month, type, interval);
      report.archivedMonths.push(`${month} ${type} ${interval}`);
      toFree -= monthRows * perRow;
    }
    if (report.archivedRows > 0) {
      // VACUUM FULL rewrites the table (needs free disk about its size, locks it for minutes); otherwise a plain VACUUM
      // marks the space reusable, which the next measurement counts as free.
      const { bytes: tableBytes } = await candleTableBytes();
      const diskNow = await freeDiskBytes(".");
      if (diskNow !== null && diskNow - tableBytes * 1.2 > cfg().minFreeDiskGb * GB) {
        await prisma.$executeRawUnsafe('VACUUM FULL "Candle"');
        report.compacted = true;
      } else {
        await prisma.$executeRawUnsafe('VACUUM "Candle"');
      }
    } else {
      warnings.push(`Database uses ${report.usedGb} GB (over ${cfg().maxSizeGb} GB) but has no intraday option / futures / stock candles to archive - check the other tables`);
    }
    report.dbSizeGb = round((await databaseSizeBytes()) / GB);
    report.usedGb = round((await databaseSizeBytes() - (await candleReusableBytes())) / GB);
  }

  // Finished daily-capture bookkeeping older than 30 days is no longer needed to resume anything.
  await prisma.dataBackfillItem.deleteMany({ where: { kind: { in: ["daily"] }, status: { in: ["DONE", "EMPTY"] }, updatedAt: { lt: new Date(Date.now() - 30 * 86_400_000) } } });

  for (const w of warnings) logger.warn({ report }, w);
  logger.info(report, "Storage guard");
  return report;
}
