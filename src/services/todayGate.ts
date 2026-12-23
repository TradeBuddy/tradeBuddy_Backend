import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { StrategyLegDto } from "../models/strategy.model.js";
import { orderCharges } from "../modules/futures/calculations/charges.js";
import { logger } from "../utils/logger.js";
import { istDateKey } from "../utils/marketHours.js";
import { datedRates, type Exchange, type Product } from "./chargeSchedule.js";

/**
 * VALIDATION_GATE=TODAY (owner decision, 2026-12-15): READY is decided by how a setup is doing TODAY, not by backtests.
 *
 * From the first scan of the day on which a setup passes every live check, its contracts are followed on paper (1 lot,
 * entered at the executable price: ask for a buy, bid for a sell). It may be READY only while closing it right now
 * (bid for a buy, ask for a sell) leaves a profit after charges. When the profit goes, READY goes. Each day starts afresh.
 *
 * This is NOT validation: a move that already happened says nothing certain about the next one, and the rule itself has
 * not been backtested. Paper auto-pilot buys on it (autoPilot.service.ts).
 * The day's entries are kept in a small file (startTodayStore), so a restart during market hours carries on from them.
 */
export interface BookQuote { bid: number | null; ask: number | null }
export interface TodayLeg { key: string; action: "BUY" | "SELL"; entry: number; lotSize: number; product: Product | "EQUITY"; exchange: Exchange; existing?: boolean }
export interface TodayTrack { day: string; since: number; legs: TodayLeg[]; unpricedSince?: number | null; inProfit?: boolean }
export interface TodayResult { ok: boolean; netPnl: number | null; since: number; detail: string }

/** Delivery shares bought and sold: STT 0.1% each way plus stamp / exchange charges, as a % of the buy value. */
const EQUITY_ROUND_TRIP_PERCENT = 0.25;
const FALLBACK_EXCHANGE_TXN_PERCENT = 0.03503;
/**
 * How old a followed contract's bid / ask may be. Only measures the paper result: an unchanged book sends no update, and
 * the contracts offered now must still pass the radar's own, much stricter, READY quote check.
 */
export const TODAY_QUOTE_MAX_AGE_MS = 120_000;
/** Profit per lot needed to turn READY; it then stays READY until the profit is gone, so it does not flicker around zero. */
export const TODAY_MIN_PROFIT = 100;
/** A short quote gap keeps the day's result; only contracts without a price for this long are replaced by the ones offered now. */
export const UNPRICED_RESTART_MS = 5 * 60_000;
const tracks = new Map<string, TodayTrack>();

const SAVE_AFTER_MS = 1_000;
/** Null until startTodayStore: tests and scripts never touch the running app's file. */
let storeFile: string | null = null;
let saveTimer: NodeJS.Timeout | null = null;

function writeStore(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  if (!storeFile) return;
  try {
    mkdirSync(path.dirname(storeFile), { recursive: true });
    writeFileSync(`${storeFile}.tmp`, JSON.stringify([...tracks]));
    renameSync(`${storeFile}.tmp`, storeFile);
  } catch (error) {
    logger.warn({ error }, "Today's setup entries not saved - a restart now would follow them afresh");
  }
}
/** Saves shortly after a change; the many changes of one scan become one write. */
function changed(): void {
  if (!storeFile || saveTimer) return;
  saveTimer = setTimeout(writeStore, SAVE_AFTER_MS);
  saveTimer.unref();
}

const isTrack = (t: unknown, day: string): t is TodayTrack => {
  const x = t as TodayTrack | null;
  return !!x && x.day === day && Number.isFinite(x.since) && Array.isArray(x.legs) && x.legs.length > 0 && x.legs.every((l) => typeof l?.key === "string" && (l.action === "BUY" || l.action === "SELL") && Number.isFinite(l.lotSize));
};

/**
 * Loads today's entries (an earlier day's are ignored) and keeps the file up to date from here on. An unreadable file
 * only means starting afresh. Call once, before the radars start; returns the final save for shutdown.
 */
export function startTodayStore(file = path.resolve("storage/today-tracks.json"), now = Date.now()): () => void {
  storeFile = file;
  try {
    const rows = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Array<[string, unknown]>) : [];
    const day = istDateKey(new Date(now));
    // The time the app was down is not a missing price: the unpriced clock starts again.
    for (const [key, track] of rows) if (isTrack(track, day)) tracks.set(key, { ...track, unpricedSince: null });
    if (tracks.size) logger.info({ setups: tracks.size }, "Today's setup entries restored after a restart");
  } catch (error) {
    logger.warn({ error }, "Today's setup entries could not be read - following setups afresh");
  }
  return () => { writeStore(); storeFile = null; };
}

const valid = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const hhmm = (t: number) => new Date(t).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false });
const rupees = (v: number) => `₹${Math.round(Math.abs(v)).toLocaleString("en-IN")}`;

/** Profit after charges if the followed contracts were closed now, 1 lot. Null when any leg has no executable price. Pure. */
export function todayNetPnl(legs: TodayLeg[], quoteOf: (key: string) => BookQuote | null | undefined, day: string): number | null {
  let net = 0;
  for (const leg of legs) {
    const q = quoteOf(leg.key);
    const exit = leg.action === "BUY" ? q?.bid : q?.ask;
    if (!valid(exit) || !valid(leg.entry)) return null;
    net += (leg.action === "BUY" ? exit - leg.entry : leg.entry - exit) * leg.lotSize;
    if (leg.product === "EQUITY") {
      if (!leg.existing) net -= (leg.entry * leg.lotSize * EQUITY_ROUND_TRIP_PERCENT) / 100;
      continue;
    }
    const dated = datedRates(leg.product, leg.exchange, day);
    const rates = { ...dated, exchangeTxnPercent: dated.exchangeTxnPercent ?? FALLBACK_EXCHANGE_TXN_PERCENT };
    net -= orderCharges(leg.action, leg.entry * leg.lotSize, rates).total + orderCharges(leg.action === "BUY" ? "SELL" : "BUY", exit * leg.lotSize, rates).total;
  }
  return Number.isFinite(net) ? Math.round(net * 100) / 100 : null;
}

/**
 * Follows `key` from its first call today and says whether it is in profit now. `legs` are the contracts offered now;
 * they are used only to start (or, when the followed contracts have had no price for five minutes, restart) the day's paper entry,
 * so a routine strike re-selection does not wipe the day's result.
 */
export function todayCheck(key: string, legs: TodayLeg[], quoteOf: (key: string) => BookQuote | null | undefined, now: number): TodayResult {
  const day = istDateKey(new Date(now));
  let track = tracks.get(key);
  if (!track || track.day !== day) {
    tracks.set(key, (track = { day, since: now, legs }));
    changed();
  }
  let net = todayNetPnl(track.legs, quoteOf, day);
  if (net !== null) track.unpricedSince = null;
  else {
    track.unpricedSince ??= now;
    const offered = now - track.unpricedSince >= UNPRICED_RESTART_MS ? todayNetPnl(legs, quoteOf, day) : null;
    if (offered !== null) {
      tracks.set(key, (track = { day, since: now, legs }));
      changed();
      net = offered;
    }
  }
  const since = hhmm(track.since);
  if (net === null) return { ok: false, netPnl: null, since: track.since, detail: `no live bid / ask to measure today's result (followed since ${since})` };
  const inProfit = track.inProfit ? net > 0 : net >= TODAY_MIN_PROFIT;
  if (inProfit !== !!track.inProfit) changed();
  track.inProfit = inProfit;
  if (!track.inProfit && net > 0) return { ok: false, netPnl: net, since: track.since, detail: `up only ${rupees(net)} per lot after charges since ${since} today - READY from ${rupees(TODAY_MIN_PROFIT)}` };
  return track.inProfit
    ? { ok: true, netPnl: net, since: track.since, detail: `up ${rupees(net)} per lot after charges since ${since} today` }
    : { ok: false, netPnl: net, since: track.since, detail: `${net < 0 ? `down ${rupees(net)}` : "no profit"} per lot after charges since ${since} today - READY when it turns to profit` };
}

/** The setup's own invalidation level broke: its old result no longer describes it, so it is followed afresh. */
export function resetToday(key: string): void {
  if (tracks.delete(key)) changed();
}
export function clearTodayTracks(): void {
  tracks.clear();
}

export const optionTodayKey = (symbol: string, strategy: string) => `OPT|${symbol.toUpperCase()}|${strategy}`;
export const futuresTodayKey = (underlying: string, profile: string, strategyId: string, side: string) => `FUT|${underlying.toUpperCase()}|${profile}|${strategyId}|${side}`;

/** Strategy legs as followed contracts: entry = the executable price every payoff figure already uses. */
export function optionTodayLegs(legs: StrategyLegDto[]): TodayLeg[] {
  return legs.map((leg) => ({
    key: leg.instrumentKey,
    action: leg.action,
    entry: leg.entryPrice ?? (leg.action === "BUY" ? leg.ask : leg.bid) ?? NaN,
    lotSize: leg.lotSize,
    product: leg.optionType === "EQ" ? "EQUITY" : "OPTION",
    exchange: leg.instrumentKey.startsWith("BSE") ? "BSE" : "NSE",
    existing: leg.existingPosition,
  }));
}
