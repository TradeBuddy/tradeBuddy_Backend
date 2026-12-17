import type { InstrumentType } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";
import { istDateKey } from "../../utils/marketHours.js";
import { getHistoricalCandles, getIntradayCandles } from "../../integrations/upstox/upstox.client.js";
import { mapCandleTuple, type NormalizedCandle } from "../../integrations/upstox/upstox.mapper.js";
import type { UpstoxCandleTuple } from "../../integrations/upstox/upstox.types.js";
import * as expiredApi from "../../integrations/upstox/upstoxExpired.client.js";
import * as candleRepo from "../../repositories/candle.repository.js";
import * as connectionRepository from "../../repositories/connection.repository.js";
import { fetchWithRateLimit } from "../candleSync.service.js";
import { isTradingDay } from "../exchangeCalendar.js";
import { runStorageGuard } from "./storageGuard.service.js";

/**
 * Upstox -> Candle table, for derivatives (V2.3 data plan, 2026-12-10). Three jobs, all idempotent (duplicate candles
 * are skipped) and resumable (progress in DataBackfillItem):
 *
 *  1. SPOT HISTORY (any plan): 1-minute and daily candles of the index underlyings, India VIX and every active stock
 *     (EQUITY instrument) - 1-minute back to January 2022, daily back to 2000 (Upstox V3's own limits).
 *  2. EXPIRED CONTRACTS (Upstox Plus): every expiry Upstox still serves (back to Oct 2024 as of 2026-12-10) - index options near the money
 *     (strikes within `strikeBand` of the underlying's range over the window) 1-minute, and every futures contract
 *     5-minute (the futures engine's smallest timeframe is 15 minutes), then stock options near the money (last
 *     `stockOptionDays` before each monthly expiry), all with open interest. Oldest expiry first, because Upstox drops the oldest month as time moves on.
 *  3. DAILY CAPTURE (any plan): after each session, that day's 1-minute candles of every live futures contract and
 *     of the nearest index option expiries near the money - so the stored history keeps growing past Upstox's
 *     6-month window once those contracts expire.
 *
 * Read-only Upstox market-data GETs, paced under Upstox's 2,000 requests / 30 minutes. Nothing is synthesised: an
 * empty answer is recorded as EMPTY, an error as FAILED (retried on a later run).
 */

const cfg = () => env.derivativeHistory;
const DAY = 86_400_000;
const IST = 19_800_000;
const INTERVAL = "1minute";
/** Futures are stored as 5-minute bars: one request covers a contract's whole ~3-month life, at a fifth of the rows. */
const FUTURE_INTERVAL = "5minute";
const intervalFor = (instrumentType: string) => (instrumentType === "FUT" || instrumentType === "FUTURE" ? FUTURE_INTERVAL : INTERVAL);
const VIX = { symbol: "INDIA VIX", key: "NSE_INDEX|India VIX" };

// ---------------------------------------------------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------------------------------------------------

export const addDays = (date: string, days: number): string => new Date(Date.parse(`${date}T12:00:00Z`) + days * DAY).toISOString().slice(0, 10);

/** [from, to] date chunks of at most `maxDays` days (Upstox caps 1-minute requests at about a month). */
export function dateChunks(from: string, to: string, maxDays = 28): Array<{ from: string; to: string }> {
  const out: Array<{ from: string; to: string }> = [];
  let start = from;
  while (start <= to) {
    const end = addDays(start, maxDays - 1) < to ? addDays(start, maxDays - 1) : to;
    out.push({ from: start, to: end });
    start = addDays(end, 1);
  }
  return out;
}

/** The download window of an expired contract: `days` calendar days ending on its expiry. */
export function windowFor(expiry: string, days: number): { from: string; to: string } {
  return { from: addDays(expiry, -(Math.max(1, days) - 1)), to: expiry };
}

/**
 * Strikes worth storing: the underlying's lowest low and highest high over the window, widened by `band` (0.03 = 3%).
 * Null without spot data for the window - then the caller keeps every strike rather than guess.
 */
export function strikeRange(spotDaily: Array<{ date: string; high: number; low: number }>, from: string, to: string, band: number): { low: number; high: number } | null {
  const inWindow = spotDaily.filter((d) => d.date >= from && d.date <= to && d.high > 0 && d.low > 0);
  if (inWindow.length === 0) return null;
  const low = Math.min(...inWindow.map((d) => d.low));
  const high = Math.max(...inWindow.map((d) => d.high));
  return { low: low * (1 - band), high: high * (1 + band) };
}

export function inRange(strike: number | undefined, range: { low: number; high: number } | null): boolean {
  if (range === null) return true;
  return typeof strike === "number" && strike >= range.low && strike <= range.high;
}

/** Expiry as stored on Instrument rows: 23:59:59 IST on the expiry date. */
export const expiryInstant = (expiry: string) => new Date(`${expiry}T18:29:59.000Z`);

/** Today's date (IST) and whether its session has closed (15:30 IST) - captures only run on finished sessions. */
export function sessionClosed(now: Date): boolean {
  const ist = new Date(now.getTime() + IST);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes() >= 15 * 60 + 35;
}

/** Inside 09:00-15:45 IST on a trading day: heavy backfills wait so they never compete with the live feed's quota. */
export function duringMarket(now: Date): boolean {
  const ist = new Date(now.getTime() + IST);
  const m = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return isTradingDay(istDateKey(now)) && m >= 9 * 60 && m < 15 * 60 + 45;
}

// ---------------------------------------------------------------------------------------------------------------------
// Upstox access, pacing, progress
// ---------------------------------------------------------------------------------------------------------------------

class Budget {
  used = 0;
  /** Runs every CHECK_EVERY requests (storage guard during a long backfill). */
  checkpoint?: () => Promise<void>;
  constructor(public max: number) {}
  get left() { return this.max - this.used; }
  /** Ends the run after the current request (e.g. the disk is getting full). */
  stop() { this.max = this.used; }
}
const CHECK_EVERY = 300;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let lastRequestAt = 0;

/** One paced Upstox request with the shared 429 back-off. */
async function paced<T>(budget: Budget, request: () => Promise<T>): Promise<T> {
  const wait = lastRequestAt + cfg().pauseMs - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();
  budget.used++;
  if (budget.checkpoint && budget.used % CHECK_EVERY === 0) await budget.checkpoint();
  return fetchWithRateLimit(request);
}

export async function marketDataToken(): Promise<string | null> {
  const connection = await connectionRepository.findAnyConnected();
  return connection?.accessToken ?? null;
}

async function itemStatus(key: string): Promise<string | null> {
  return (await prisma.dataBackfillItem.findUnique({ where: { key }, select: { status: true } }))?.status ?? null;
}

async function markItem(key: string, data: { kind: string; underlying: string; expiry?: string | null; status: string; rows?: number; error?: string | null }): Promise<void> {
  await prisma.dataBackfillItem.upsert({
    where: { key },
    create: { key, kind: data.kind, underlying: data.underlying, expiry: data.expiry ?? null, status: data.status, rows: data.rows ?? 0, attempts: 1, error: data.error ?? null },
    update: { status: data.status, rows: data.rows ?? 0, error: data.error ?? null, attempts: { increment: 1 } },
  });
}

const finished = (status: string | null) => status === "DONE" || status === "EMPTY";

/** Instrument id for an expired contract: the existing row for the same contract when we have one (it was live while we tracked it), else a new inactive row keyed by Upstox's expired key. */
async function instrumentForExpired(c: expiredApi.ExpiredContract, underlying: string): Promise<string> {
  const type: InstrumentType = c.instrument_type === "FUT" ? "FUTURE" : "OPTION";
  const expiry = expiryInstant(c.expiry);
  const existing = await prisma.instrument.findFirst({
    where: {
      underlyingSymbol: underlying,
      instrumentType: type,
      expiry,
      ...(type === "OPTION" ? { strike: c.strike_price, optionType: c.instrument_type as "CE" | "PE" } : {}),
    },
    select: { id: true },
  });
  if (existing) return existing.id;
  const row = await prisma.instrument.upsert({
    where: { instrumentKey: c.instrument_key },
    create: {
      instrumentKey: c.instrument_key,
      symbol: c.trading_symbol,
      name: c.trading_symbol,
      exchange: c.exchange ?? c.instrument_key.split("_")[0],
      instrumentType: type,
      underlyingSymbol: underlying,
      expiry,
      strike: type === "OPTION" ? c.strike_price ?? null : null,
      optionType: type === "OPTION" ? (c.instrument_type as "CE" | "PE") : null,
      lotSize: c.lot_size ?? 1,
      tickSize: c.tick_size ?? 0.05,
      isActive: false,
    },
    update: {},
    select: { id: true },
  });
  return row.id;
}

async function save(instrumentId: string, interval: string, tuples: UpstoxCandleTuple[]): Promise<number> {
  const candles: NormalizedCandle[] = tuples.map(mapCandleTuple);
  return candleRepo.upsertMany(instrumentId, interval, candles);
}

// ---------------------------------------------------------------------------------------------------------------------
// 1. Spot history (any plan)
// ---------------------------------------------------------------------------------------------------------------------

async function spotInstrumentId(symbol: string, key: string): Promise<string | null> {
  const found = await prisma.instrument.findFirst({ where: { OR: [{ instrumentKey: key }, { symbol, instrumentType: { in: ["INDEX", "EQUITY"] } }] }, select: { id: true } });
  if (found) return found.id;
  // An index the app does not trade (e.g. MIDCPNIFTY, BANKEX): an inactive row, only to hang its history on.
  if (!/^(NSE|BSE)_INDEX\|/.test(key)) return null;
  const created = await prisma.instrument.create({ data: { instrumentKey: key, symbol, name: symbol, exchange: key.slice(0, 3), instrumentType: "INDEX", isActive: false }, select: { id: true } });
  return created.id;
}

/** Every active stock, with its spot key (empty unless DERIVATIVE_HISTORY_STOCKS). */
async function stockUnderlyings(): Promise<Array<{ symbol: string; key: string }>> {
  if (!cfg().stocks) return [];
  const rows = await prisma.instrument.findMany({ where: { instrumentType: "EQUITY", isActive: true }, select: { symbol: true, instrumentKey: true }, orderBy: { symbol: "asc" } });
  return rows.map((r) => ({ symbol: r.symbol, key: r.instrumentKey }));
}

async function backfillSpot(token: string, budget: Budget, now: Date, summary: RunSummary): Promise<void> {
  const today = istDateKey(now);
  for (const u of [...cfg().optionUnderlyings, VIX, ...(await stockUnderlyings())]) {
    if (budget.left <= 0) return;
    const instrumentId = await spotInstrumentId(u.symbol, u.key);
    if (!instrumentId) { summary.notes.push(`${u.symbol}: no spot instrument row - skipped`); continue; }
    // Daily since 2000: one request per decade.
    const dayKey = `spot:${u.key}:day:2000`;
    if (!finished(await itemStatus(dayKey)) && budget.left > 0) {
      let rows = 0;
      for (const chunk of [{ from: "2000-01-01", to: "2009-12-31" }, { from: "2010-01-01", to: "2019-12-31" }, { from: "2020-01-01", to: today }]) {
        const r = await paced(budget, () => getHistoricalCandles(u.key, "days", "1", chunk.to, chunk.from, token));
        rows += await save(instrumentId, "day", r.data?.candles ?? []);
      }
      await markItem(dayKey, { kind: "spot-day", underlying: u.symbol, status: "DONE", rows });
      summary.rows += rows;
    }
    // 1-minute since January 2022, one month per request; completed past months are never fetched again.
    for (const chunk of dateChunks("2022-01-01", addDays(today, -1), 28)) {
      if (budget.left <= 0) return;
      const key = `spot:${u.key}:${INTERVAL}:${chunk.from}`;
      const closedChunk = chunk.to < addDays(today, -1);
      if (finished(await itemStatus(key)) && closedChunk) continue;
      try {
        const r = await paced(budget, () => getHistoricalCandles(u.key, "minutes", "1", chunk.to, chunk.from, token));
        const rows = await save(instrumentId, INTERVAL, r.data?.candles ?? []);
        await markItem(key, { kind: "spot-1m", underlying: u.symbol, status: closedChunk ? ((r.data?.candles ?? []).length ? "DONE" : "EMPTY") : "PENDING", rows });
        summary.rows += rows;
      } catch (error) {
        await markItem(key, { kind: "spot-1m", underlying: u.symbol, status: "FAILED", error: (error as Error).message });
        summary.failed++;
      }
    }
  }
}

async function spotDaily(symbol: string, key: string): Promise<Array<{ date: string; high: number; low: number }>> {
  const instrumentId = await spotInstrumentId(symbol, key);
  if (!instrumentId) return [];
  const rows = await prisma.candle.findMany({ where: { instrumentId, interval: "day", timestamp: { gte: new Date(Date.now() - 900 * DAY) } }, select: { timestamp: true, high: true, low: true } });
  return rows.map((r) => ({ date: istDateKey(r.timestamp), high: Number(r.high), low: Number(r.low) }));
}

// ---------------------------------------------------------------------------------------------------------------------
// 2. Expired contracts (Upstox Plus)
// ---------------------------------------------------------------------------------------------------------------------

export interface RunSummary {
  requests: number;
  rows: number;
  contractsDone: number;
  failed: number;
  plusAvailable: boolean | null;
  complete: boolean;
  notes: string[];
}

const newSummary = (): RunSummary => ({ requests: 0, rows: 0, contractsDone: 0, failed: 0, plusAvailable: null, complete: false, notes: [] });

async function downloadExpiredContract(c: expiredApi.ExpiredContract, underlying: string, window: { from: string; to: string }, token: string, budget: Budget, summary: RunSummary): Promise<boolean> {
  const interval = intervalFor(c.instrument_type);
  const key = `expired:${c.instrument_key}:${interval}`;
  if (finished(await itemStatus(key))) return true;
  // 1-minute requests are capped at about a month; a 5-minute request covers a futures contract's whole life.
  const chunks = dateChunks(window.from, window.to, interval === INTERVAL ? 28 : 100);
  if (budget.left < chunks.length) return false;
  const kind = c.instrument_type === "FUT" ? "expired-future" : "expired-option";
  try {
    const instrumentId = await instrumentForExpired(c, underlying);
    let rows = 0;
    let candles = 0;
    for (const chunk of chunks) {
      const tuples = await paced(budget, () => expiredApi.getExpiredCandles(c.instrument_key, interval, chunk.to, chunk.from, token));
      candles += tuples.length;
      rows += await save(instrumentId, interval, tuples);
    }
    await markItem(key, { kind, underlying, expiry: c.expiry, status: candles ? "DONE" : "EMPTY", rows });
    summary.rows += rows;
    summary.contractsDone++;
  } catch (error) {
    if (expiredApi.isPlusRequired(error)) throw error;
    await markItem(key, { kind, underlying, expiry: c.expiry, status: "FAILED", error: (error as Error).message });
    summary.failed++;
  }
  return true;
}

/** High / low of the stored futures contract with this expiry over the window, as one row for strikeRange; null if none. */
async function futuresWindowRange(symbol: string, expiry: string, window: { from: string; to: string }, anyExpiry = false): Promise<{ date: string; high: number; low: number } | null> {
  const agg = await prisma.candle.aggregate({
    where: {
      // Same expiry first; when Upstox has none (e.g. Dec 2024), any futures contract trading in the window (basis ~1%).
      instrument: { underlyingSymbol: symbol, instrumentType: "FUTURE", ...(anyExpiry ? {} : { expiry: expiryInstant(expiry) }) },
      timestamp: { gte: new Date(`${window.from}T00:00:00+05:30`), lte: new Date(`${window.to}T23:59:59+05:30`) },
    },
    _min: { low: true },
    _max: { high: true },
  });
  const low = agg._min.low === null ? NaN : Number(agg._min.low);
  const high = agg._max.high === null ? NaN : Number(agg._max.high);
  if (Number.isFinite(low) && Number.isFinite(high) && low > 0) return { date: window.from, high, low };
  return anyExpiry ? null : futuresWindowRange(symbol, expiry, window, true);
}

/** Every contract of one underlying + expiry; the listing itself is skipped once all its contracts are finished. */
async function backfillExpiry(u: { symbol: string; key: string }, expiry: string, options: boolean, token: string, budget: Budget, summary: RunSummary, spot: Array<{ date: string; high: number; low: number }>, optionDays?: number): Promise<boolean> {
  const listKey = `list:${options ? "options" : "futures"}:${u.key}:${expiry}`;
  if (finished(await itemStatus(listKey))) return true;
  if (budget.left < 2) return false;
  const contracts = await paced(budget, () => (options ? expiredApi.getExpiredOptionContracts(u.key, expiry, token) : expiredApi.getExpiredFutureContracts(u.key, expiry, token)));
  let wanted = contracts;
  if (options) {
    const weekly = contracts.some((c) => c.weekly);
    const window = windowFor(expiry, optionDays ?? (weekly ? cfg().weeklyOptionDays : cfg().monthlyOptionDays));
    // Stocks: the same expiry's futures prices (never adjusted), because Upstox adjusts stock history for later splits
    // and bonuses while old option strikes keep their original prices. Falls back to spot.
    const futures = optionDays !== undefined ? await futuresWindowRange(u.symbol, expiry, window) : null;
    const range = futures ? strikeRange([futures], window.from, window.to, cfg().strikeBand) : strikeRange(spot, window.from, window.to, cfg().strikeBand);
    if (range === null) summary.notes.push(`${u.symbol} ${expiry}: no spot range - all ${contracts.length} strikes kept`);
    wanted = contracts.filter((c) => inRange(c.strike_price, range));
  }
  const rowsBefore = summary.rows;
  for (const c of wanted) {
    const days = options ? (optionDays ?? (c.weekly ? cfg().weeklyOptionDays : cfg().monthlyOptionDays)) : cfg().futureDays;
    if (!(await downloadExpiredContract(c, u.symbol, windowFor(c.expiry ?? expiry, days), token, budget, summary))) return false;
  }
  const kind = options ? "expired-option" : "expired-future";
  const failedHere = await prisma.dataBackfillItem.count({ where: { underlying: u.symbol, expiry, status: "FAILED", kind } });
  const emptyHere = await prisma.dataBackfillItem.count({ where: { underlying: u.symbol, expiry, status: "EMPTY", kind } });
  await markItem(listKey, { kind: "list", underlying: u.symbol, expiry, status: failedHere ? "PENDING" : "DONE", rows: wanted.length });
  logger.info(`${u.symbol} ${expiry} ${options ? "options" : "futures"}: ${wanted.length} contracts, ${summary.rows - rowsBefore} candles saved, ${emptyHere} empty at Upstox, ${failedHere} failed`);
  return true;
}

/** Futures underlyings (index + stock) with their spot keys, from the instrument master. */
async function futuresUnderlyings(): Promise<Array<{ symbol: string; key: string }>> {
  const symbols = (await prisma.instrument.findMany({ where: { instrumentType: "FUTURE" }, distinct: ["underlyingSymbol"], select: { underlyingSymbol: true } }))
    .map((r) => r.underlyingSymbol).filter((s): s is string => Boolean(s));
  const indexKeys = new Map(cfg().optionUnderlyings.map((u) => [u.symbol, u.key]));
  const spots = await prisma.instrument.findMany({ where: { symbol: { in: symbols }, instrumentType: { in: ["INDEX", "EQUITY"] } }, select: { symbol: true, instrumentKey: true } });
  const spotKey = new Map(spots.map((s) => [s.symbol, s.instrumentKey]));
  return symbols.map((symbol) => ({ symbol, key: indexKeys.get(symbol) ?? spotKey.get(symbol) ?? "" })).filter((u) => u.key);
}

async function backfillExpired(token: string, budget: Budget, summary: RunSummary): Promise<boolean> {
  // Futures (one request per contract), then index options, then stock options (largest and least used - last).
  const plan: Array<{ u: { symbol: string; key: string }; options: boolean; optionDays?: number }> = [
    ...(await futuresUnderlyings()).map((u) => ({ u, options: false })),
    ...cfg().optionUnderlyings.map((u) => ({ u, options: true })),
    ...(cfg().stockOptionDays > 0 ? (await stockUnderlyings()).map((u) => ({ u, options: true, optionDays: cfg().stockOptionDays })) : []),
  ];
  for (const { u, options, optionDays } of plan) {
    if (budget.left < 3) return false;
    let expiries: string[];
    try {
      expiries = (await paced(budget, () => expiredApi.getExpiries(u.key, token))).slice().sort();
      summary.plusAvailable = true;
    } catch (error) {
      if (expiredApi.isPlusRequired(error)) {
        summary.plusAvailable = false;
        summary.notes.push("Upstox Plus not active on the connected account (UDAPI1149) - expired contracts skipped");
        return true;
      }
      summary.failed++;
      summary.notes.push(`${u.symbol}: expiries failed - ${(error as Error).message}`);
      continue;
    }
    const spot = options ? await spotDaily(u.symbol, u.key) : [];
    for (const expiry of expiries) {
      try {
        if (!(await backfillExpiry(u, expiry, options, token, budget, summary, spot, optionDays))) return false;
      } catch (error) {
        if (expiredApi.isPlusRequired(error)) { summary.plusAvailable = false; return true; }
        summary.failed++;
        summary.notes.push(`${u.symbol} ${expiry}: ${(error as Error).message}`);
      }
    }
  }
  return true;
}

// ---------------------------------------------------------------------------------------------------------------------
// 3. Daily capture of live contracts (any plan)
// ---------------------------------------------------------------------------------------------------------------------

/** Live contracts worth storing for one session: every futures contract, and index options of the nearest expiries near the money. */
async function liveContracts(date: string): Promise<Array<{ id: string; key: string; underlying: string; interval: string }>> {
  const dayStart = new Date(`${date}T00:00:00.000Z`);
  const futures = await prisma.instrument.findMany({ where: { instrumentType: "FUTURE", isActive: true, expiry: { gte: dayStart } }, select: { id: true, instrumentKey: true, underlyingSymbol: true } });
  const out = futures.map((f) => ({ id: f.id, key: f.instrumentKey, underlying: f.underlyingSymbol ?? "", interval: FUTURE_INTERVAL }));
  for (const u of cfg().optionUnderlyings) {
    const expiries = (await prisma.instrument.findMany({ where: { underlyingSymbol: u.symbol, instrumentType: "OPTION", isActive: true, expiry: { gte: dayStart } }, distinct: ["expiry"], orderBy: { expiry: "asc" }, select: { expiry: true }, take: cfg().liveOptionExpiries }))
      .map((r) => r.expiry).filter((e): e is Date => e !== null);
    if (!expiries.length) continue;
    const spot = await spotDaily(u.symbol, u.key);
    const recent = spot.filter((d) => d.date <= date).sort((a, b) => a.date.localeCompare(b.date)).slice(-5);
    const range = strikeRange(recent, recent[0]?.date ?? date, date, cfg().strikeBand + 0.02);
    const options = await prisma.instrument.findMany({ where: { underlyingSymbol: u.symbol, instrumentType: "OPTION", isActive: true, expiry: { in: expiries } }, select: { id: true, instrumentKey: true, strike: true } });
    for (const o of options) if (inRange(o.strike === null ? undefined : Number(o.strike), range)) out.push({ id: o.id, key: o.instrumentKey, underlying: u.symbol, interval: INTERVAL });
  }
  return out;
}

async function captureDay(date: string, token: string, budget: Budget, summary: RunSummary, now: Date): Promise<boolean> {
  const today = date === istDateKey(now);
  for (const c of await liveContracts(date)) {
    if (budget.left <= 0) return false;
    const key = `daily:${date}:${c.key}:${c.interval}`;
    if (finished(await itemStatus(key))) continue;
    const minutes = c.interval === FUTURE_INTERVAL ? "5" : "1";
    try {
      const r = await paced(budget, () => (today ? getIntradayCandles(c.key, "minutes", minutes, token) : getHistoricalCandles(c.key, "minutes", minutes, date, date, token)));
      const tuples = (r.data?.candles ?? []).filter((t) => istDateKey(new Date(t[0])) === date);
      const rows = await save(c.id, c.interval, tuples);
      await markItem(key, { kind: "daily", underlying: c.underlying, status: tuples.length ? "DONE" : "EMPTY", rows });
      summary.rows += rows;
      summary.contractsDone++;
    } catch (error) {
      await markItem(key, { kind: "daily", underlying: c.underlying, status: "FAILED", error: (error as Error).message });
      summary.failed++;
    }
  }
  await markItem(`dailydone:${date}`, { kind: "dailydone", underlying: "*", status: "DONE" });
  return true;
}

/** Finished sessions not yet captured, oldest first - up to 5 back, so a server that was down catches up. */
export async function pendingCaptureDays(now: Date): Promise<string[]> {
  const today = istDateKey(now);
  const days: string[] = [];
  for (let i = 5; i >= 0; i--) {
    const d = addDays(today, -i);
    if (!isTradingDay(d)) continue;
    if (d === today && !sessionClosed(now)) continue;
    if (finished(await itemStatus(`dailydone:${d}`))) continue;
    days.push(d);
  }
  return days;
}

// ---------------------------------------------------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------------------------------------------------

/** Daily capture job: true when every finished session is stored. */
export async function runDailyCapture(now = new Date()): Promise<RunSummary> {
  const summary = newSummary();
  const token = await marketDataToken();
  if (!token) { summary.notes.push("No connected Upstox account"); return summary; }
  const budget = new Budget(cfg().maxRequestsPerRun);
  summary.complete = true;
  for (const day of await pendingCaptureDays(now)) {
    if (!(await captureDay(day, token, budget, summary, now))) { summary.complete = false; break; }
  }
  summary.requests = budget.used;
  logger.info(summary, "Derivative daily capture");
  return summary;
}

/** Backfill job: spot history, then expired contracts. `complete` = nothing left for now (or Upstox Plus missing). */
let backfillRunning = false;

export async function runBackfill(now = new Date(), options: { maxRequests?: number } = {}): Promise<RunSummary> {
  const summary = newSummary();
  // The evening and overnight jobs share one run at a time (two would double the request rate).
  if (backfillRunning) { summary.notes.push("Backfill already running"); return summary; }
  backfillRunning = true;
  try {
    return await backfillOnce(now, options, summary);
  } finally {
    backfillRunning = false;
  }
}

async function backfillOnce(now: Date, options: { maxRequests?: number }, summary: RunSummary): Promise<RunSummary> {
  const token = await marketDataToken();
  if (!token) { summary.notes.push("No connected Upstox account"); return summary; }
  const budget = new Budget(options.maxRequests ?? cfg().maxRequestsPerRun);
  // A long run can add tens of GB: archive old months when over the limit, and stop before the disk fills.
  budget.checkpoint = async () => {
    const guard = await runStorageGuard();
    if (guard.freeDiskGb !== null && guard.freeDiskGb < env.storageGuard.minFreeDiskGb) {
      summary.notes.push(`Stopped: only ${guard.freeDiskGb} GB free on disk (minimum ${env.storageGuard.minFreeDiskGb} GB)`);
      budget.stop();
    }
  };
  await backfillSpot(token, budget, now, summary);
  summary.complete = budget.left > 0 && (await backfillExpired(token, budget, summary));
  summary.requests = budget.used;
  logger.info(summary, "Derivative history backfill");
  return summary;
}

/** One underlying + expiry by hand (CLI `data -- expiry NIFTY 2024-10-03 [futures]`): options of a configured index, or futures. */
export async function backfillSingleExpiry(symbol: string, expiry: string, futures: boolean, maxRequests = 400): Promise<RunSummary> {
  const summary = newSummary();
  const token = await marketDataToken();
  if (!token) { summary.notes.push("No connected Upstox account"); return summary; }
  const index = cfg().optionUnderlyings.find((x) => x.symbol === symbol);
  const stock = index ? undefined : (await stockUnderlyings()).find((x) => x.symbol === symbol);
  const u = futures ? (await futuresUnderlyings()).find((x) => x.symbol === symbol) : (index ?? stock);
  if (!u) { summary.notes.push(`${symbol}: not a configured ${futures ? "futures" : "option"} underlying`); return summary; }
  const budget = new Budget(maxRequests);
  summary.complete = await backfillExpiry(u, expiry, !futures, token, budget, summary, futures ? [] : await spotDaily(u.symbol, u.key), stock ? cfg().stockOptionDays : undefined);
  summary.requests = budget.used;
  return summary;
}

/** Progress for the status command / admin: item counts by kind and status, and stored 1-minute candles by type. */
export async function backfillStatus(): Promise<{ items: Array<{ kind: string; status: string; count: number; rows: number }>; candles: Array<{ type: string; interval: string; rows: number; from: Date | null; to: Date | null }> }> {
  const items = await prisma.dataBackfillItem.groupBy({ by: ["kind", "status"], _count: { _all: true }, _sum: { rows: true }, orderBy: [{ kind: "asc" }, { status: "asc" }] });
  const candles = await prisma.$queryRaw<Array<{ type: string; interval: string; rows: bigint; from: Date | null; to: Date | null }>>`
    SELECT i."instrumentType"::text AS type, c.interval, count(*) AS rows, min(c.timestamp) AS "from", max(c.timestamp) AS "to"
    FROM "Candle" c JOIN "Instrument" i ON i.id = c."instrumentId" GROUP BY 1, 2 ORDER BY 1, 2`;
  return {
    items: items.map((i) => ({ kind: i.kind, status: i.status, count: i._count._all, rows: i._sum.rows ?? 0 })),
    candles: candles.map((c) => ({ ...c, rows: Number(c.rows) })),
  };
}
