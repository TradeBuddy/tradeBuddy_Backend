import { createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { prisma } from "../config/database.js";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { istDateKey } from "../utils/marketHours.js";
import * as marketSnapshotRepository from "../repositories/marketSnapshot.repository.js";
import type { ArchiveRow } from "../repositories/marketSnapshot.repository.js";
import { archivedDayRows, archivedDays, gzLines } from "./snapshotArchive.service.js";

/**
 * Option price history for backtests: one closing quote per near-the-money contract per trading day.
 *
 * Built after the close from the 1-minute MarketSnapshot rows the live feed already records (or, to backfill, from
 * the snapshot JSON archive): ~375 minute rows per contract per day become one. Two tiers, like the minute archive:
 *
 * - Postgres (OptionDailyQuote) keeps the last `dbRetentionDays` - fast to query.
 * - Older days move to gzipped JSON-lines files, one per month: `<dir>/<YYYY>/<YYYY-MM>.<run>.ndjson.gz`.
 *   Rows are deleted from Postgres only after their file is written and read back with the same line count;
 *   readers de-duplicate across part files and tiers by contract + day.
 *
 * The closing quote is the last two-sided quote (bid > 0, ask >= bid) at or before 15:30 IST with an underlying
 * price, for strikes within `strikeBand` of that underlying price.
 */

export interface OptionContract {
  underlyingSymbol: string;
  /** YYYY-MM-DD */
  expiry: string;
  strike: number;
  optionType: "CE" | "PE";
}

export interface OptionDailyQuoteRow extends OptionContract {
  /** IST trading day, YYYY-MM-DD. */
  date: string;
  bid: number;
  ask: number;
  ltp: number | null;
  iv: number | null;
  oi: number | null;
  volume: number | null;
  underlyingPrice: number;
  /** ISO time of the closing quote. */
  capturedAt: string;
}

const DAY_MS = 86_400_000;
const historyRoot = () => resolve(env.optionHistory.dir);
const closeOf = (dayKey: string) => new Date(`${dayKey}T15:30:00+05:30`).getTime();
const nextDay = (dayKey: string) => istDateKey(new Date(new Date(`${dayKey}T12:00:00+05:30`).getTime() + DAY_MS));
export const quoteKey = (q: Pick<OptionDailyQuoteRow, "date" | "underlyingSymbol" | "expiry" | "strike"> & { optionType: string }) => `${q.date}|${q.underlyingSymbol}|${q.expiry}|${q.strike}|${q.optionType}`;

/**
 * Pure, streaming: keeps each instrument's last usable quote of `dayKey`. Feed it every minute row of the day (any
 * order, duplicates fine), then `finish` turns the survivors into daily quotes for the option contracts given.
 */
export class ClosingQuoteCollector {
  private readonly latest = new Map<string, ArchiveRow>();
  private readonly from: number;
  private readonly close: number;

  constructor(private readonly dayKey: string) {
    this.from = new Date(`${dayKey}T00:00:00+05:30`).getTime();
    this.close = closeOf(dayKey);
  }

  add(row: ArchiveRow): void {
    const at = Date.parse(row.capturedAt);
    if (!(at >= this.from && at <= this.close)) return;
    if (!(row.bid !== null && row.bid > 0 && row.ask !== null && row.ask >= row.bid)) return;
    if (!(row.underlyingPrice !== null && row.underlyingPrice > 0)) return;
    const seen = this.latest.get(row.instrumentId);
    if (!seen || Date.parse(seen.capturedAt) < at) this.latest.set(row.instrumentId, row);
  }

  instrumentIds(): string[] {
    return [...this.latest.keys()];
  }

  finish(contracts: Map<string, OptionContract>, strikeBand = env.optionHistory.strikeBand): OptionDailyQuoteRow[] {
    const out: OptionDailyQuoteRow[] = [];
    for (const [instrumentId, row] of this.latest) {
      const contract = contracts.get(instrumentId);
      if (!contract || contract.expiry < this.dayKey) continue;
      const underlying = row.underlyingPrice as number;
      if (Math.abs(contract.strike / underlying - 1) > strikeBand) continue;
      out.push({
        ...contract,
        date: this.dayKey,
        bid: row.bid as number,
        ask: row.ask as number,
        ltp: row.ltp > 0 ? row.ltp : null,
        iv: row.iv,
        oi: row.oi,
        volume: row.volume,
        underlyingPrice: underlying,
        capturedAt: row.capturedAt,
      });
    }
    return out.sort((a, b) => a.underlyingSymbol.localeCompare(b.underlyingSymbol) || a.expiry.localeCompare(b.expiry) || a.strike - b.strike || a.optionType.localeCompare(b.optionType));
  }
}

/** Option contracts for these instrument ids (inactive/expired ones included - expired contracts are kept, never deleted). */
async function contractsFor(instrumentIds: string[]): Promise<Map<string, OptionContract>> {
  const map = new Map<string, OptionContract>();
  for (let i = 0; i < instrumentIds.length; i += 5000) {
    const rows = await prisma.instrument.findMany({
      where: { id: { in: instrumentIds.slice(i, i + 5000) }, instrumentType: "OPTION", strike: { not: null }, expiry: { not: null }, optionType: { not: null } },
      select: { id: true, underlyingSymbol: true, symbol: true, strike: true, expiry: true, optionType: true },
    });
    for (const row of rows) {
      map.set(row.id, {
        underlyingSymbol: row.underlyingSymbol ?? row.symbol,
        expiry: (row.expiry as Date).toISOString().slice(0, 10),
        strike: Number(row.strike),
        optionType: String(row.optionType) as "CE" | "PE",
      });
    }
  }
  return map;
}

/** Replaces one day's quotes in Postgres (idempotent - a rerun rebuilds the day). */
async function saveDay(dayKey: string, quotes: OptionDailyQuoteRow[]): Promise<void> {
  await prisma.$transaction([
    prisma.optionDailyQuote.deleteMany({ where: { date: dayKey } }),
    prisma.optionDailyQuote.createMany({ data: quotes.map((q) => ({ ...q, capturedAt: new Date(q.capturedAt) })), skipDuplicates: true }),
  ]);
}

export interface BuildDayResult {
  day: string;
  source: "DB" | "ARCHIVE";
  quotes: number;
  underlyings: number;
}

/** Builds one day's closing quotes from the minute rows still in Postgres. */
export async function buildDayFromDb(dayKey: string): Promise<BuildDayResult> {
  const from = new Date(`${dayKey}T00:00:00+05:30`);
  const to = new Date(from.getTime() + DAY_MS);
  const ids = await marketSnapshotRepository.listInstrumentIdsWithSnapshots();
  const contracts = await contractsFor(ids);
  const collector = new ClosingQuoteCollector(dayKey);
  for (const instrumentId of contracts.keys()) {
    for (const row of await marketSnapshotRepository.findMinuteRowsForArchive(instrumentId, from, to)) collector.add(row);
  }
  const quotes = collector.finish(contracts);
  if (quotes.length) await saveDay(dayKey, quotes);
  return { day: dayKey, source: "DB", quotes: quotes.length, underlyings: new Set(quotes.map((q) => q.underlyingSymbol)).size };
}

/** Builds one day's closing quotes from the snapshot JSON archive (backfill of days already moved out of Postgres). */
export async function buildDayFromArchive(dayKey: string): Promise<BuildDayResult> {
  const collector = new ClosingQuoteCollector(dayKey);
  for await (const row of archivedDayRows(dayKey)) collector.add(row);
  const contracts = await contractsFor(collector.instrumentIds());
  const quotes = collector.finish(contracts);
  if (quotes.length) await saveDay(dayKey, quotes);
  return { day: dayKey, source: "ARCHIVE", quotes: quotes.length, underlyings: new Set(quotes.map((q) => q.underlyingSymbol)).size };
}

// --- JSON tier ----------------------------------------------------------------

/** Pure: groups quotes by month and names each month's part file. */
export function monthFiles(quotes: OptionDailyQuoteRow[], runId: string): Map<string, OptionDailyQuoteRow[]> {
  const byFile = new Map<string, OptionDailyQuoteRow[]>();
  for (const quote of quotes) {
    const month = quote.date.slice(0, 7);
    const file = join(month.slice(0, 4), `${month}.${runId}.ndjson.gz`);
    byFile.set(file, [...(byFile.get(file) ?? []), quote]);
  }
  return byFile;
}

async function writeVerified(path: string, rows: OptionDailyQuoteRow[]): Promise<void> {
  const tmp = `${path}.tmp`;
  try {
    await pipeline(Readable.from(rows.map((row) => `${JSON.stringify(row)}\n`)), createGzip({ level: 9 }), createWriteStream(tmp));
    let count = 0;
    for await (const line of gzLines(tmp)) if (line) count++;
    if (count !== rows.length) throw new Error(`option history verification failed for ${path}: wrote ${rows.length} lines, read back ${count}`);
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

export interface ArchiveQuotesResult {
  days: number;
  rows: number;
  files: string[];
}

/** Moves days older than the Postgres retention window to the monthly JSON files, then deletes them from Postgres. */
export async function archiveOldQuotes(now = new Date()): Promise<ArchiveQuotesResult> {
  const cutoff = istDateKey(new Date(now.getTime() - env.optionHistory.dbRetentionDays * DAY_MS));
  const old = await prisma.optionDailyQuote.findMany({ where: { date: { lt: cutoff } }, orderBy: [{ date: "asc" }] });
  if (old.length === 0) return { days: 0, rows: 0, files: [] };
  const rows: OptionDailyQuoteRow[] = old.map((q) => ({ ...q, optionType: q.optionType as "CE" | "PE", capturedAt: q.capturedAt.toISOString() }));
  const runId = `${now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${process.pid}`;
  const files: string[] = [];
  for (const [file, monthRows] of monthFiles(rows, runId)) {
    const path = join(historyRoot(), file);
    await mkdir(join(historyRoot(), file.slice(0, 4)), { recursive: true });
    await writeVerified(path, monthRows);
    files.push(path);
  }
  // Only now, with every file safely on disk, remove those days from Postgres.
  const days = [...new Set(rows.map((r) => r.date))];
  await prisma.optionDailyQuote.deleteMany({ where: { date: { in: days } } });
  return { days: days.length, rows: rows.length, files };
}

/** Quotes from the JSON tier for months overlapping [from, to]; de-duplicated across part files (latest capture wins). */
async function readArchivedQuotes(from: string, to: string, underlyingSymbol?: string): Promise<OptionDailyQuoteRow[]> {
  const best = new Map<string, OptionDailyQuoteRow>();
  for (const year of (await readdir(historyRoot()).catch(() => [] as string[])).filter((name) => /^\d{4}$/.test(name))) {
    for (const name of await readdir(join(historyRoot(), year)).catch(() => [] as string[])) {
      const month = /^(\d{4}-\d{2})\..*\.ndjson\.gz$/.exec(name)?.[1];
      if (!month || month < from.slice(0, 7) || month > to.slice(0, 7)) continue;
      for await (const line of gzLines(join(historyRoot(), year, name))) {
        const row = JSON.parse(line) as OptionDailyQuoteRow;
        if (row.date < from || row.date > to || (underlyingSymbol && row.underlyingSymbol !== underlyingSymbol)) continue;
        const key = quoteKey(row);
        const seen = best.get(key);
        if (!seen || seen.capturedAt < row.capturedAt) best.set(key, row);
      }
    }
  }
  return [...best.values()];
}

/** Daily option quotes across both tiers for [from, to] (YYYY-MM-DD, inclusive). Postgres wins where both have a row. */
export async function getOptionDailyQuotes(input: { from: string; to: string; underlyingSymbol?: string }): Promise<OptionDailyQuoteRow[]> {
  const [archived, recent] = await Promise.all([
    readArchivedQuotes(input.from, input.to, input.underlyingSymbol).catch((error) => {
      logger.warn({ error }, "Option history files unreadable - using Postgres rows only");
      return [] as OptionDailyQuoteRow[];
    }),
    prisma.optionDailyQuote.findMany({ where: { date: { gte: input.from, lte: input.to }, ...(input.underlyingSymbol ? { underlyingSymbol: input.underlyingSymbol } : {}) } }),
  ]);
  const byKey = new Map<string, OptionDailyQuoteRow>();
  for (const row of archived) byKey.set(quoteKey(row), row);
  for (const q of recent) byKey.set(quoteKey(q), { ...q, optionType: q.optionType as "CE" | "PE", capturedAt: q.capturedAt.toISOString() });
  return [...byKey.values()].sort((a, b) => a.date.localeCompare(b.date) || quoteKey(a).localeCompare(quoteKey(b)));
}

// --- jobs ---------------------------------------------------------------------

/** IST days that already have quotes in either tier. */
async function builtDays(): Promise<Set<string>> {
  const days = new Set((await prisma.optionDailyQuote.findMany({ distinct: ["date"], select: { date: true } })).map((row) => row.date));
  for (const row of await readArchivedQuotes("0000-01-01", "9999-12-31")) days.add(row.date);
  return days;
}

/**
 * The daily job, after the close: builds every day whose minute rows are still in Postgres (today, plus any day a
 * server outage skipped while the minutes were still there), then moves old days to the JSON tier. Runs before the
 * snapshot archive moves minutes out of Postgres.
 */
export async function runOptionHistoryDaily(now = new Date()): Promise<{ built: BuildDayResult[]; archived: ArchiveQuotesResult }> {
  const built: BuildDayResult[] = [];
  const ids = await marketSnapshotRepository.listInstrumentIdsWithSnapshots();
  const oldest = await marketSnapshotRepository.findOldestCapturedAt(ids);
  const today = istDateKey(now);
  const pastClose = now.getTime() >= closeOf(today);
  if (oldest) {
    const have = new Set((await prisma.optionDailyQuote.findMany({ where: { date: { gte: istDateKey(oldest) } }, distinct: ["date"], select: { date: true } })).map((r) => r.date));
    for (let day = istDateKey(oldest); day <= today; day = nextDay(day)) {
      if (day === today ? !pastClose : have.has(day)) continue;
      const result = await buildDayFromDb(day);
      if (result.quotes) {
        built.push(result);
        logger.info(result, "Built daily option quotes");
      }
    }
  }
  return { built, archived: await archiveOldQuotes(now) };
}

/** One-off backfill from the snapshot JSON archive: every archived day not built yet, oldest first. */
export async function backfillFromArchive(input: { from?: string; to?: string } = {}): Promise<BuildDayResult[]> {
  const done = await builtDays();
  const days = [...(await archivedDays())].filter((day) => !done.has(day) && (!input.from || day >= input.from) && (!input.to || day <= input.to)).sort();
  const results: BuildDayResult[] = [];
  for (const day of days) {
    const result = await buildDayFromArchive(day);
    results.push(result);
    logger.info(result, "Backfilled daily option quotes from the snapshot archive");
  }
  return results;
}
