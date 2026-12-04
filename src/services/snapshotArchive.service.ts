import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { istDateKey, isIndianMarketOpen } from "../utils/marketHours.js";
import * as marketSnapshotRepository from "../repositories/marketSnapshot.repository.js";
import type { ArchiveRow, SeriesPoint } from "../repositories/marketSnapshot.repository.js";

/**
 * Snapshot history in two tiers, so the project keeps every 1-minute data
 * point without Postgres growing forever:
 *
 * - Postgres keeps the last `dbRetentionDays` (what the live app reads: the
 *   latest price fallback and the 70-minute OI warm-up).
 * - Older days move to gzipped JSON-lines files, one JSON object per line,
 *   `<dir>/<YYYY>/<YYYY-MM-DD>.<run>.ndjson.gz` (IST day). Each line is the
 *   last snapshot an instrument had in that minute, every column kept.
 *
 * Safety: a day's rows are deleted from Postgres only after its file is
 * written, re-read, and its line count matches. A run that dies half-way
 * leaves its rows in Postgres; the next run writes another part file for the
 * same day, and readers de-duplicate by (instrument, minute).
 *
 * One archiver at a time across processes (the server's daily job and the
 * `npm run snapshots:archive` CLI): a lock file in the archive folder holds
 * the owner's pid; a lock left by a dead process is taken over.
 */

const DAY_MS = 86_400_000;
let running = false;

export interface ArchiveDayResult {
  day: string;
  instruments: number;
  rowsArchived: number;
  rowsDeleted: number;
  file: string | null;
}

export interface ArchiveRunResult {
  skipped?: "ALREADY_RUNNING" | "NOTHING_TO_ARCHIVE";
  days: ArchiveDayResult[];
}

/**
 * Whether a caller looping over runs (the daily job, the CLI) should stop:
 * nothing left, a short run (backlog cleared), or - as a hard guard against
 * any loop that doesn't advance - a run that removed no rows at all.
 */
export function archiveBacklogDone(result: ArchiveRunResult, maxDaysPerRun: number): boolean {
  if (result.skipped) return true;
  if (result.days.length < maxDaysPerRun) return true;
  return result.days.reduce((sum, day) => sum + day.rowsDeleted, 0) === 0;
}

const LOCK_FILE = ".archive.lock";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Takes the cross-process archive lock; null when another live process holds it. */
async function acquireLock(): Promise<(() => Promise<void>) | null> {
  await mkdir(archiveRoot(), { recursive: true });
  const path = join(archiveRoot(), LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(path, "wx");
      await handle.writeFile(String(process.pid));
      await handle.close();
      return () => rm(path, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = Number((await readFile(path, "utf8").catch(() => "")).trim());
      if (Number.isInteger(owner) && owner > 0 && isAlive(owner)) return null;
      await rm(path, { force: true }); // left behind by a process that died
    }
  }
  return null;
}

/** Temp files can only be leftovers of a crashed run once the lock is ours. */
async function removeStaleTempFiles(): Promise<void> {
  const years = await readdir(archiveRoot()).catch(() => [] as string[]);
  for (const year of years.filter((name) => /^\d{4}$/.test(name))) {
    for (const name of await readdir(join(archiveRoot(), year)).catch(() => [] as string[])) {
      if (name.endsWith(".tmp")) await rm(join(archiveRoot(), year, name), { force: true });
    }
  }
}

/** Lines of a gzipped file; a read or decompression error rejects instead of crashing the process. */
export async function* gzLines(path: string): AsyncGenerator<string> {
  const gunzip = createGunzip();
  let failure: unknown = null;
  const piping = pipeline(createReadStream(path), gunzip).catch((error) => {
    failure = error;
    gunzip.destroy(error as Error);
  });
  const reader = createInterface({ input: gunzip, crlfDelay: Infinity });
  try {
    for await (const line of reader) if (line.trim()) yield line;
  } finally {
    reader.close();
  }
  await piping;
  if (failure) throw failure;
}

const archiveRoot = () => resolve(env.snapshotArchive.dir);
const istDayStart = (dayKey: string) => new Date(`${dayKey}T00:00:00+05:30`);

/** Gzipped JSON-lines writer that knows how many lines it wrote. */
async function writeDayFile(path: string, rows: AsyncIterable<ArchiveRow>): Promise<number> {
  let count = 0;
  const lines = Readable.from(
    (async function* () {
      for await (const row of rows) {
        count++;
        yield `${JSON.stringify(row)}\n`;
      }
    })()
  );
  await pipeline(lines, createGzip({ level: 9 }), createWriteStream(path));
  return count;
}

async function countLines(path: string): Promise<number> {
  let count = 0;
  for await (const line of gzLines(path)) if (line) count++;
  return count;
}

/** Moves one IST day of snapshots from Postgres to its archive file. */
async function archiveDay(dayKey: string, instrumentIds: string[], runId: string, deleteRows = true): Promise<ArchiveDayResult> {
  const from = istDayStart(dayKey);
  const to = new Date(from.getTime() + DAY_MS);
  const dir = join(archiveRoot(), dayKey.slice(0, 4));
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${dayKey}.${runId}.ndjson.gz`);
  const tmp = `${file}.tmp`;

  const withRows = new Set<string>();
  const rows = (async function* () {
    for (const instrumentId of instrumentIds) {
      const minuteRows = await marketSnapshotRepository.findMinuteRowsForArchive(instrumentId, from, to);
      if (minuteRows.length) withRows.add(instrumentId);
      yield* minuteRows;
    }
  })();

  let written: number;
  try {
    written = await writeDayFile(tmp, rows);
    if (written === 0) {
      await rm(tmp, { force: true });
      return { day: dayKey, instruments: 0, rowsArchived: 0, rowsDeleted: 0, file: null };
    }
    const verified = await countLines(tmp);
    if (verified !== written) throw new Error(`archive verification failed for ${dayKey}: wrote ${written} lines, read back ${verified}`);
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }

  // Only now, with the file safely on disk, remove the day from Postgres.
  let rowsDeleted = 0;
  for (const instrumentId of deleteRows ? withRows : []) {
    const latest = await marketSnapshotRepository.findLatestCapturedAt(instrumentId);
    const keep = latest && latest >= from && latest < to ? latest : null;
    rowsDeleted += await marketSnapshotRepository.deleteRange(instrumentId, from, to, keep);
  }
  return { day: dayKey, instruments: withRows.size, rowsArchived: written, rowsDeleted, file };
}

/**
 * Archives the oldest days that are past the Postgres retention window (at
 * most `maxDaysPerRun` per call). Meant for after the market closes.
 */
export async function runSnapshotArchive(now = new Date()): Promise<ArchiveRunResult> {
  if (running) return { skipped: "ALREADY_RUNNING", days: [] };
  running = true;
  let release: (() => Promise<void>) | null = null;
  try {
    release = await acquireLock();
    if (!release) return { skipped: "ALREADY_RUNNING", days: [] };
    await removeStaleTempFiles();
    const { dbRetentionDays, maxDaysPerRun } = env.snapshotArchive;
    const cutoffKey = istDateKey(new Date(now.getTime() - dbRetentionDays * DAY_MS));
    const instrumentIds = await marketSnapshotRepository.listInstrumentIdsWithSnapshots();
    const oldest = await marketSnapshotRepository.findOldestCapturedAt(instrumentIds);
    if (!oldest || istDateKey(oldest) >= cutoffKey) return { skipped: "NOTHING_TO_ARCHIVE", days: [] };

    // Unique per run and process, so two runs can never share a file name.
    const runId = `${now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${process.pid}`;
    const days: ArchiveDayResult[] = [];
    let dayKey = istDateKey(oldest);
    while (dayKey < cutoffKey && days.length < maxDaysPerRun) {
      const result = await archiveDay(dayKey, instrumentIds, runId);
      days.push(result);
      logger.info(result, "Archived snapshot day to JSON");
      dayKey = istDateKey(new Date(istDayStart(dayKey).getTime() + DAY_MS + 12 * 60 * 60 * 1000));
    }
    return { days };
  } finally {
    await release?.();
    running = false;
  }
}

export interface CompactResult {
  skipped?: "ALREADY_RUNNING" | "MARKET_OPEN" | "NOTHING_TO_ARCHIVE";
  days: ArchiveDayResult[];
  /** Days already in the archive (left as they are). */
  alreadyArchived: string[];
  rowsKept: number;
  bytesBefore: number;
  bytesAfter: number;
}

/** IST day keys that already have at least one archive part file. */
export async function archivedDays(): Promise<Set<string>> {
  const days = new Set<string>();
  const years = await readdir(archiveRoot()).catch(() => [] as string[]);
  for (const year of years.filter((name) => /^\d{4}$/.test(name))) {
    for (const name of await readdir(join(archiveRoot(), year)).catch(() => [] as string[])) {
      const match = /^(\d{4}-\d{2}-\d{2})\..*\.ndjson\.gz$/.exec(name);
      if (match) days.add(match[1]);
    }
  }
  return days;
}

/**
 * One-time cleanup for a table too big to shrink with VACUUM FULL on a full
 * disk. With the market closed (so nothing is being written):
 * 1. archive every day not yet in the archive - up to and including today -
 *    reading only (no row-by-row deletes, which would write GBs of WAL);
 * 2. keep each instrument's latest row and TRUNCATE the rest, in one
 *    transaction (compactToLatestRows) - the disk space comes back at once.
 * Any failure before step 2 leaves the table untouched.
 */
export async function compactSnapshotsToArchive(now = new Date()): Promise<CompactResult> {
  const empty = { days: [], alreadyArchived: [], rowsKept: 0, bytesBefore: 0, bytesAfter: 0 };
  if (isIndianMarketOpen(now)) return { skipped: "MARKET_OPEN", ...empty };
  if (running) return { skipped: "ALREADY_RUNNING", ...empty };
  running = true;
  let release: (() => Promise<void>) | null = null;
  try {
    release = await acquireLock();
    if (!release) return { skipped: "ALREADY_RUNNING", ...empty };
    await removeStaleTempFiles();

    const instrumentIds = await marketSnapshotRepository.listInstrumentIdsWithSnapshots();
    const oldest = await marketSnapshotRepository.findOldestAnyCapturedAt(instrumentIds);
    if (!oldest) return { skipped: "NOTHING_TO_ARCHIVE", ...empty };

    const bytesBefore = await marketSnapshotRepository.tableSizeBytes();
    const done = await archivedDays();
    const runId = `${now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${process.pid}`;
    const todayKey = istDateKey(now);
    const days: ArchiveDayResult[] = [];
    const alreadyArchived: string[] = [];
    for (let dayKey = istDateKey(oldest); dayKey <= todayKey; dayKey = istDateKey(new Date(istDayStart(dayKey).getTime() + DAY_MS + 12 * 60 * 60 * 1000))) {
      if (done.has(dayKey)) {
        alreadyArchived.push(dayKey);
        continue;
      }
      const result = await archiveDay(dayKey, instrumentIds, runId, false);
      days.push(result);
      logger.info(result, "Archived snapshot day to JSON (compact mode, nothing deleted yet)");
    }

    const rowsKept = await marketSnapshotRepository.compactToLatestRows(instrumentIds);
    const bytesAfter = await marketSnapshotRepository.tableSizeBytes();
    return { days, alreadyArchived, rowsKept, bytesBefore, bytesAfter };
  } finally {
    await release?.();
    running = false;
  }
}

/** Test hook. */
export function resetSnapshotArchiveState(): void {
  running = false;
}

/** Every archived minute row of one IST day, across its part files, streamed (duplicates across parts included). */
export async function* archivedDayRows(dayKey: string): AsyncGenerator<ArchiveRow> {
  const dir = join(archiveRoot(), dayKey.slice(0, 4));
  const files = (await readdir(dir).catch(() => [] as string[])).filter((name) => name.startsWith(`${dayKey}.`) && name.endsWith(".ndjson.gz"));
  for (const name of files) {
    for await (const line of gzLines(join(dir, name))) yield JSON.parse(line) as ArchiveRow;
  }
}

/** Archived minute rows for these instruments in [from, to), one per (instrument, minute) - latest capturedAt wins across part files. */
export async function readArchivedRows(instrumentIds: string[], from: Date, to: Date): Promise<ArchiveRow[]> {
  const wanted = new Set(instrumentIds);
  const best = new Map<string, ArchiveRow>();
  for (let day = istDayStart(istDateKey(from)); day < to; day = new Date(day.getTime() + DAY_MS)) {
    const dayKey = istDateKey(new Date(day.getTime() + 12 * 60 * 60 * 1000));
    const dir = join(archiveRoot(), dayKey.slice(0, 4));
    let files: string[];
    try {
      files = (await readdir(dir)).filter((name) => name.startsWith(`${dayKey}.`) && name.endsWith(".ndjson.gz"));
    } catch {
      continue; // No archive for that year/day.
    }
    for (const name of files) {
      for await (const line of gzLines(join(dir, name))) {
        const row = JSON.parse(line) as ArchiveRow;
        const minute = new Date(row.minute);
        if (!wanted.has(row.instrumentId) || minute < from || minute >= to) continue;
        const key = `${row.instrumentId}|${row.minute}`;
        const existing = best.get(key);
        if (!existing || row.capturedAt > existing.capturedAt) best.set(key, row);
      }
    }
  }
  return [...best.values()];
}

/**
 * Minute series across both tiers - recent minutes from Postgres, older ones
 * from the JSON archive - ordered by instrument then minute, like
 * findMinuteSeries. Postgres wins where both have a minute.
 */
export async function getMinuteSeries(instrumentIds: string[], from: Date, to: Date): Promise<SeriesPoint[]> {
  if (instrumentIds.length === 0) return [];
  const [live, archived] = await Promise.all([
    marketSnapshotRepository.findMinuteSeries(instrumentIds, from, to),
    readArchivedRows(instrumentIds, from, to).catch((error) => {
      logger.warn({ error }, "Snapshot archive unreadable - using Postgres history only");
      return [] as ArchiveRow[];
    }),
  ]);
  const byKey = new Map<string, SeriesPoint>();
  for (const row of archived) {
    byKey.set(`${row.instrumentId}|${new Date(row.minute).getTime()}`, { instrumentId: row.instrumentId, minute: new Date(row.minute), ltp: row.ltp, oi: row.oi, volume: row.volume });
  }
  for (const point of live) byKey.set(`${point.instrumentId}|${point.minute.getTime()}`, point);
  return [...byKey.values()].sort((a, b) => a.instrumentId.localeCompare(b.instrumentId) || a.minute.getTime() - b.minute.getTime());
}

/**
 * Column order of the COPY export (scripts/snapshotExport.sql) - one tab-separated
 * line per MarketSnapshot row, in the table's physical (≈ insertion) order.
 */
export const COPY_COLUMNS = [
  "instrumentId", "instrumentKey", "capturedAt", "ltp", "bid", "ask", "bidQty", "askQty", "volume",
  "oi", "changeInOi", "iv", "delta", "gamma", "theta", "vega", "rho", "underlyingPrice",
] as const;

export interface StreamArchiveResult {
  skipped?: "ALREADY_RUNNING" | "MARKET_OPEN";
  rowsRead: number;
  duplicatesDropped: number;
  malformedLines: number;
  /** Rows of days that already had an archive file (left as they are). */
  alreadyArchivedRows: number;
  days: Array<{ day: string; rowsArchived: number; file: string }>;
}

const copyNumber = (value: string): number | null => (value === "\\N" || value === "" ? null : Number(value));

/** COPY text format: timestamp(3) without time zone, stored in UTC. */
function copyTimestamp(value: string): Date {
  return new Date(`${value.replace(" ", "T")}Z`);
}

/**
 * Fast one-pass archive for a huge table on a full disk. Reads the whole
 * MarketSnapshot table once, sequentially (piped from `psql ... COPY TO
 * STDOUT` - no sort, no temp files), and writes the per-day gzipped JSON files
 * directly. The per-instrument index route takes hours on bloated data;
 * this is bounded by sequential disk speed.
 *
 * Duplicates are dropped on the fly with O(instruments) memory: rows of one
 * instrument arrive in time order, so a row whose capturedAt equals that
 * instrument's previous row is the same tick stored again (the old 15 s,
 * 24x7 writer), and only the last row of each minute is kept. Days that
 * already have an archive file are skipped. Every file is re-read and its
 * line count checked; on any error all of this run's files are removed and
 * nothing in Postgres is touched (deleting is the separate compaction step).
 */
export async function archiveFromCopyStream(
  lines: AsyncIterable<string>,
  options: {
    now?: Date;
    onProgress?: (rowsRead: number) => void;
    /** Must resolve only if the export completed (e.g. psql exited 0); a rejection discards every file of this run. */
    beforePublish?: () => Promise<void>;
  } = {}
): Promise<StreamArchiveResult> {
  const now = options.now ?? new Date();
  const result: StreamArchiveResult = { rowsRead: 0, duplicatesDropped: 0, malformedLines: 0, alreadyArchivedRows: 0, days: [] };
  if (isIndianMarketOpen(now)) return { ...result, skipped: "MARKET_OPEN" };
  if (running) return { ...result, skipped: "ALREADY_RUNNING" };
  running = true;
  let release: (() => Promise<void>) | null = null;

  type Writer = { tmp: string; file: string; gzip: ReturnType<typeof createGzip>; done: Promise<void>; count: number };
  const writers = new Map<string, Writer>();
  try {
    release = await acquireLock();
    if (!release) return { ...result, skipped: "ALREADY_RUNNING" };
    await removeStaleTempFiles();
    const archived = await archivedDays();
    const runId = `${now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${process.pid}`;

    const writerFor = async (day: string): Promise<Writer> => {
      const existing = writers.get(day);
      if (existing) return existing;
      const dir = join(archiveRoot(), day.slice(0, 4));
      await mkdir(dir, { recursive: true });
      const file = join(dir, `${day}.${runId}.ndjson.gz`);
      const tmp = `${file}.tmp`;
      const gzip = createGzip({ level: 6 });
      const writer: Writer = { tmp, file, gzip, done: pipeline(gzip, createWriteStream(tmp)), count: 0 };
      writer.done.catch(() => undefined); // surfaced when awaited below
      writers.set(day, writer);
      return writer;
    };
    const emit = async (row: ArchiveRow) => {
      const day = istDateKey(new Date(row.capturedAt));
      if (archived.has(day)) {
        result.alreadyArchivedRows++;
        return;
      }
      const writer = await writerFor(day);
      writer.count++;
      if (!writer.gzip.write(`${JSON.stringify(row)}\n`)) await new Promise<void>((done) => writer.gzip.once("drain", done));
    };

    const lastSeen = new Map<string, number>();
    const pending = new Map<string, ArchiveRow>();
    for await (const line of lines) {
      if (!line) continue;
      const f = line.split("\t");
      if (f.length !== COPY_COLUMNS.length) {
        result.malformedLines++;
        continue;
      }
      result.rowsRead++;
      if (options.onProgress && result.rowsRead % 1_000_000 === 0) options.onProgress(result.rowsRead);
      const [instrumentId] = f;
      const captured = copyTimestamp(f[2]);
      const t = captured.getTime();
      if (Number.isNaN(t)) {
        result.malformedLines++;
        continue;
      }
      if (lastSeen.get(instrumentId) === t) {
        result.duplicatesDropped++;
        continue;
      }
      lastSeen.set(instrumentId, t);
      const minute = Math.floor(t / 60_000) * 60_000;
      const row: ArchiveRow = {
        instrumentId,
        instrumentKey: f[1] === "\\N" ? null : f[1],
        minute: new Date(minute).toISOString(),
        capturedAt: captured.toISOString(),
        ltp: Number(f[3]),
        bid: copyNumber(f[4]),
        ask: copyNumber(f[5]),
        bidQty: copyNumber(f[6]),
        askQty: copyNumber(f[7]),
        volume: copyNumber(f[8]),
        oi: copyNumber(f[9]),
        changeInOi: copyNumber(f[10]),
        iv: copyNumber(f[11]),
        delta: copyNumber(f[12]),
        gamma: copyNumber(f[13]),
        theta: copyNumber(f[14]),
        vega: copyNumber(f[15]),
        rho: copyNumber(f[16]),
        underlyingPrice: copyNumber(f[17]),
      };
      const held = pending.get(instrumentId);
      if (held && held.minute !== row.minute) {
        await emit(held);
        pending.set(instrumentId, row);
      } else if (!held || row.capturedAt >= held.capturedAt) {
        pending.set(instrumentId, row); // a later row in the same minute replaces the held one
      } else {
        result.duplicatesDropped++;
      }
    }
    for (const row of pending.values()) await emit(row);

    // Close, confirm the export really completed, verify, publish.
    for (const writer of writers.values()) writer.gzip.end();
    for (const writer of writers.values()) await writer.done;
    await options.beforePublish?.();
    for (const [day, writer] of writers) {
      const verified = await countLines(writer.tmp);
      if (verified !== writer.count) throw new Error(`archive verification failed for ${day}: wrote ${writer.count} lines, read back ${verified}`);
    }
    for (const [day, writer] of [...writers].sort(([a], [b]) => a.localeCompare(b))) {
      await rename(writer.tmp, writer.file);
      result.days.push({ day, rowsArchived: writer.count, file: writer.file });
    }
    return result;
  } catch (error) {
    for (const writer of writers.values()) {
      writer.gzip.destroy();
      await rm(writer.tmp, { force: true });
    }
    throw error;
  } finally {
    await release?.();
    running = false;
  }
}
