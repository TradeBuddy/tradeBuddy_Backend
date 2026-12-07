import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";
import { istDateKey, isIndianMarketOpen } from "../../utils/marketHours.js";
import { startDailyIstJob } from "../../utils/dailySchedule.js";
import { ClosingQuoteCollector, type OptionContract, type OptionDailyQuoteRow } from "../../services/optionHistory.service.js";
import { archivedDayRows, archivedDays } from "../../services/snapshotArchive.service.js";
import type { ArchiveRow } from "../../repositories/marketSnapshot.repository.js";

/**
 * Builds one closing quote per near-the-money option per day for the real-price backtest (OptionRealCloseQuote).
 *
 * Why this exists: the live WebSocket feed's option ticks carry no underlying price, and the existing OptionDailyQuote
 * build (optionHistory.service, left untouched) drops every row without one - so it keeps nothing from feed data.
 * Here the underlying price comes from the underlying's OWN recorded snapshot at or just before the option quote
 * (at most MAX_SPOT_STALENESS_MS earlier). No spot price that close -> the quote is dropped and counted, never guessed.
 *
 * Only reads the existing tables/archive (MarketSnapshot, Instrument, snapshot JSON archive) and the existing pure
 * ClosingQuoteCollector (same close cut-off, strike band and expiry rules as OptionDailyQuote); writes only its own table.
 */

export const MAX_SPOT_STALENESS_MS = 2 * 60_000;
export type UnderlyingSource = "FEED" | "SPOT_SNAPSHOT";
export interface SpotPoint { at: number; ltp: number }

const DAY_MS = 86_400_000;
const closeOf = (dayKey: string) => new Date(`${dayKey}T15:30:00+05:30`);
const dayStart = (dayKey: string) => new Date(`${dayKey}T00:00:00+05:30`);
const nextDay = (dayKey: string) => new Date(Date.parse(`${dayKey}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
const contractKey = (c: Pick<OptionContract, "underlyingSymbol" | "expiry" | "strike" | "optionType">) => `${c.underlyingSymbol}|${c.expiry}|${c.strike}|${c.optionType}`;
const twoSided = (r: Pick<ArchiveRow, "bid" | "ask">) => r.bid !== null && r.bid > 0 && r.ask !== null && r.ask >= r.bid;

/** Pure: the last spot price at or before `at`, no older than `maxStaleMs`. `series` sorted by time ascending. */
export function spotAt(series: SpotPoint[] | undefined, at: number, maxStaleMs = MAX_SPOT_STALENESS_MS): number | null {
  if (!series?.length) return null;
  let lo = 0;
  let hi = series.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid].at <= at) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (found < 0) return null;
  const p = series[found];
  return at - p.at <= maxStaleMs && p.ltp > 0 ? p.ltp : null;
}

/**
 * Pure: turns each option's last two-sided row of the day into closing quotes. A row keeps the feed's own underlying
 * price when it has one; otherwise the underlying's snapshot price is attached. Then the existing collector applies
 * the OptionDailyQuote rules (before 15:30 IST, unexpired, strike within the band).
 */
export function closingQuotes(input: {
  dayKey: string;
  rows: ArchiveRow[];
  contracts: Map<string, OptionContract>;
  spotSeries: Map<string, SpotPoint[]>;
  strikeBand?: number;
}): { quotes: Array<OptionDailyQuoteRow & { underlyingSource: UnderlyingSource }>; droppedNoSpot: number } {
  const collector = new ClosingQuoteCollector(input.dayKey);
  const source = new Map<string, UnderlyingSource>();
  let droppedNoSpot = 0;
  for (const row of input.rows) {
    const contract = input.contracts.get(row.instrumentId);
    if (!contract || !twoSided(row)) continue;
    let price = row.underlyingPrice !== null && row.underlyingPrice > 0 ? row.underlyingPrice : null;
    let from: UnderlyingSource = "FEED";
    if (price === null) {
      price = spotAt(input.spotSeries.get(contract.underlyingSymbol), Date.parse(row.capturedAt));
      from = "SPOT_SNAPSHOT";
    }
    if (price === null) { droppedNoSpot++; continue; }
    source.set(contractKey(contract), from);
    collector.add({ ...row, underlyingPrice: price });
  }
  const quotes = collector.finish(input.contracts, input.strikeBand).map((q) => ({ ...q, underlyingSource: source.get(contractKey(q)) ?? "FEED" }));
  return { quotes, droppedNoSpot };
}

// --- data access -------------------------------------------------------------------------------------------------

async function contractsFor(ids: string[]): Promise<Map<string, OptionContract>> {
  const map = new Map<string, OptionContract>();
  for (let i = 0; i < ids.length; i += 5000) {
    const rows = await prisma.instrument.findMany({
      where: { id: { in: ids.slice(i, i + 5000) }, instrumentType: "OPTION", strike: { not: null }, expiry: { not: null }, optionType: { not: null } },
      select: { id: true, underlyingSymbol: true, symbol: true, strike: true, expiry: true, optionType: true },
    });
    for (const r of rows) {
      map.set(r.id, { underlyingSymbol: r.underlyingSymbol ?? r.symbol, expiry: (r.expiry as Date).toISOString().slice(0, 10), strike: Number(r.strike), optionType: String(r.optionType) as "CE" | "PE" });
    }
  }
  return map;
}

/** Spot instruments (index / equity) keyed by instrument id -> underlying symbol. */
async function spotInstruments(symbols?: string[]): Promise<Map<string, string>> {
  const rows = await prisma.instrument.findMany({
    where: { instrumentType: { in: ["INDEX", "EQUITY"] }, underlyingSymbol: symbols ? { in: symbols } : { not: null } },
    select: { id: true, underlyingSymbol: true, symbol: true },
  });
  return new Map(rows.map((r) => [r.id, r.underlyingSymbol ?? r.symbol]));
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** Each option's last two-sided snapshot of the day (up to the close), straight from Postgres. */
async function latestOptionRowsFromDb(dayKey: string): Promise<ArchiveRow[]> {
  const rows = await prisma.$queryRaw<Array<Record<string, unknown>>>`
    SELECT DISTINCT ON (m."instrumentId") m."instrumentId", m."capturedAt", m."ltp", m."bid", m."ask", m."iv", m."oi", m."volume", m."underlyingPrice"
    FROM "MarketSnapshot" m JOIN "Instrument" i ON i."id" = m."instrumentId"
    WHERE i."instrumentType" = 'OPTION' AND m."capturedAt" >= (${dayStart(dayKey)}::timestamptz AT TIME ZONE 'UTC') AND m."capturedAt" <= (${closeOf(dayKey)}::timestamptz AT TIME ZONE 'UTC') AND m."bid" > 0 AND m."ask" >= m."bid"
    ORDER BY m."instrumentId", m."capturedAt" DESC`;
  return rows.map((r) => {
    const at = (r.capturedAt as Date).toISOString();
    return {
      instrumentId: String(r.instrumentId), instrumentKey: null, minute: at, capturedAt: at, ltp: Number(r.ltp), bid: num(r.bid), ask: num(r.ask),
      bidQty: null, askQty: null, volume: num(r.volume), oi: num(r.oi), changeInOi: null, iv: num(r.iv), delta: null, gamma: null, theta: null, vega: null, rho: null,
      underlyingPrice: num(r.underlyingPrice),
    };
  });
}

async function spotSeriesFromDb(dayKey: string, spots: Map<string, string>): Promise<Map<string, SpotPoint[]>> {
  const out = new Map<string, SpotPoint[]>();
  const ids = [...spots.keys()];
  for (let i = 0; i < ids.length; i += 1000) {
    const rows = await prisma.marketSnapshot.findMany({
      where: { instrumentId: { in: ids.slice(i, i + 1000) }, capturedAt: { gte: dayStart(dayKey), lte: closeOf(dayKey) } },
      select: { instrumentId: true, capturedAt: true, ltp: true },
    });
    for (const r of rows) {
      const symbol = spots.get(r.instrumentId) as string;
      const list = out.get(symbol) ?? [];
      list.push({ at: r.capturedAt.getTime(), ltp: Number(r.ltp) });
      out.set(symbol, list);
    }
  }
  for (const s of out.values()) s.sort((a, b) => a.at - b.at);
  return out;
}

export interface BuildRealCloseResult { day: string; source: "DB" | "ARCHIVE"; quotes: number; underlyings: number; fromSpotSnapshot: number; droppedNoSpot: number }

async function save(dayKey: string, quotes: Array<OptionDailyQuoteRow & { underlyingSource: UnderlyingSource }>): Promise<void> {
  const data = quotes.map((q) => ({
    date: q.date, underlyingSymbol: q.underlyingSymbol, expiry: q.expiry, strike: q.strike, optionType: q.optionType, bid: q.bid, ask: q.ask, ltp: q.ltp,
    iv: q.iv, oi: q.oi, volume: q.volume, underlyingPrice: q.underlyingPrice, underlyingSource: q.underlyingSource, capturedAt: new Date(q.capturedAt),
  }));
  await prisma.$transaction([prisma.optionRealCloseQuote.deleteMany({ where: { date: dayKey } }), prisma.optionRealCloseQuote.createMany({ data })]);
}

function result(day: string, source: BuildRealCloseResult["source"], built: ReturnType<typeof closingQuotes>): BuildRealCloseResult {
  return {
    day, source, quotes: built.quotes.length, underlyings: new Set(built.quotes.map((q) => q.underlyingSymbol)).size,
    fromSpotSnapshot: built.quotes.filter((q) => q.underlyingSource === "SPOT_SNAPSHOT").length, droppedNoSpot: built.droppedNoSpot,
  };
}

/** One day from the minute snapshots still in Postgres. Saves only when something was built (a rerun replaces the day). */
export async function buildRealCloseDayFromDb(dayKey: string): Promise<BuildRealCloseResult> {
  const rows = await latestOptionRowsFromDb(dayKey);
  const contracts = await contractsFor(rows.map((r) => r.instrumentId));
  const spots = await spotInstruments([...new Set([...contracts.values()].map((c) => c.underlyingSymbol))]);
  const built = closingQuotes({ dayKey, rows, contracts, spotSeries: await spotSeriesFromDb(dayKey, spots), strikeBand: env.optionHistory.strikeBand });
  if (built.quotes.length) await save(dayKey, built.quotes);
  return result(dayKey, "DB", built);
}

/** One day from the snapshot JSON archive (days already moved out of Postgres). */
export async function buildRealCloseDayFromArchive(dayKey: string): Promise<BuildRealCloseResult> {
  const spots = await spotInstruments();
  const close = closeOf(dayKey).getTime();
  const latest = new Map<string, ArchiveRow>();
  const series = new Map<string, SpotPoint[]>();
  for await (const row of archivedDayRows(dayKey)) {
    const at = Date.parse(row.capturedAt);
    if (at > close) continue;
    const symbol = spots.get(row.instrumentId);
    if (symbol) {
      const list = series.get(symbol) ?? [];
      list.push({ at, ltp: row.ltp });
      series.set(symbol, list);
    } else if (twoSided(row)) {
      const seen = latest.get(row.instrumentId);
      if (!seen || Date.parse(seen.capturedAt) < at) latest.set(row.instrumentId, row);
    }
  }
  for (const s of series.values()) s.sort((a, b) => a.at - b.at);
  const contracts = await contractsFor([...latest.keys()]);
  const built = closingQuotes({ dayKey, rows: [...latest.values()], contracts, spotSeries: series, strikeBand: env.optionHistory.strikeBand });
  if (built.quotes.length) await save(dayKey, built.quotes);
  return result(dayKey, "ARCHIVE", built);
}

async function builtDays(): Promise<Set<string>> {
  return new Set((await prisma.optionRealCloseQuote.findMany({ distinct: ["date"], select: { date: true } })).map((r) => r.date));
}

/**
 * Builds every day not built yet: days still in Postgres (today only after the close), and - when `archive` - days
 * only in the snapshot JSON archive, oldest first. `rebuild` redoes days already built.
 */
export async function buildRealCloses(input: { archive?: boolean; from?: string; to?: string; rebuild?: boolean; now?: Date } = {}): Promise<BuildRealCloseResult[]> {
  const now = input.now ?? new Date();
  const today = istDateKey(now);
  const done = input.rebuild ? new Set<string>() : await builtDays();
  const inRange = (d: string) => (!input.from || d >= input.from) && (!input.to || d <= input.to);
  const results: BuildRealCloseResult[] = [];
  const oldest = (await prisma.marketSnapshot.findFirst({ orderBy: { capturedAt: "asc" }, select: { capturedAt: true } }))?.capturedAt;
  const dbDays = new Set<string>();
  if (oldest) {
    for (let d = istDateKey(oldest); d <= today; d = nextDay(d)) {
      dbDays.add(d);
      if (done.has(d) || !inRange(d) || (d === today && now.getTime() < closeOf(today).getTime())) continue;
      const r = await buildRealCloseDayFromDb(d);
      if (r.quotes) results.push(r);
    }
  }
  if (input.archive) {
    for (const d of [...(await archivedDays())].filter((x) => !dbDays.has(x) && !done.has(x) && inRange(x)).sort()) {
      const r = await buildRealCloseDayFromArchive(d);
      if (r.quotes) results.push(r);
    }
  }
  for (const r of results) logger.info(r, "Real-price options backtest: closing quotes built");
  return results;
}

export async function getRealCloseQuotes(input: { from: string; to: string; underlyingSymbol?: string }): Promise<OptionDailyQuoteRow[]> {
  const rows = await prisma.optionRealCloseQuote.findMany({ where: { date: { gte: input.from, lte: input.to }, ...(input.underlyingSymbol ? { underlyingSymbol: input.underlyingSymbol } : {}) } });
  return rows.map((q) => ({
    date: q.date, underlyingSymbol: q.underlyingSymbol, expiry: q.expiry, strike: q.strike, optionType: q.optionType as "CE" | "PE", bid: q.bid, ask: q.ask,
    ltp: q.ltp, iv: q.iv, oi: q.oi, volume: q.volume, underlyingPrice: q.underlyingPrice, capturedAt: q.capturedAt.toISOString(),
  }));
}

export async function realCloseStats(): Promise<{ rows: number; days: number; firstDay: string | null; lastDay: string | null }> {
  const days = [...(await builtDays())].sort();
  return { rows: await prisma.optionRealCloseQuote.count(), days: days.length, firstDay: days[0] ?? null, lastDay: days[days.length - 1] ?? null };
}

/**
 * Daily at 15:50 IST (OPTIONS_REAL_CLOSES_DAILY_AT) - after the close, before the 16:00 snapshot archive moves minutes
 * out of Postgres. Also picks up archived days a downtime missed. Returns a stop function.
 */
export function startRealCloseWorker(): () => void {
  return startDailyIstJob("options-real-closes", process.env.OPTIONS_REAL_CLOSES_DAILY_AT ?? "15:50", async () => {
    if (isIndianMarketOpen()) return false;
    await buildRealCloses({ archive: true });
    return true;
  });
}
