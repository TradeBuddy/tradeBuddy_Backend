import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { logger } from "../utils/logger.js";
import { istDateKey } from "../utils/marketHours.js";
import type { SignalRow } from "../modules/futures/services/futuresSignal.service.js";
import { todayNetPnl, type BookQuote, type TodayLeg } from "./todayGate.js";

/**
 * Every setup (index or stock, options or futures) that turned Ready today, with the price it could be bought at then -
 * so someone who bought it still finds it after it stops being Ready. Options are kept here, in a small file across
 * restarts (a new day starts empty); futures come from the stored futures signals, the same ones "Past opportunities"
 * shows. A record of what was shown, never a validation.
 */
export interface TodaySignal {
  symbol: string;
  /** Strategy in plain words ("Buy Put", "Intraday SELL"). */
  label: string;
  contract: string;
  legs: TodayLeg[];
  /** Panel page with the full plan. */
  link?: string;
}
interface Stored extends TodaySignal { id: string; day: string; shownAt: number; lastReadyAt: number }
export interface TodaySignalDto {
  id: string; kind: "OPTION" | "FUTURE"; symbol: string; label: string; contract: string; lotSize: number; shownAt: string; ready: boolean;
  /** Buying 1 lot when it was shown and closing it now, after charges. Null = no price. */
  pnl: number | null;
  target: number | null; stop: number | null; link: string | null;
  /** Futures: how it ended (evaluation outcome code), or ENTRY_PENDING while its entry price has not been reached. */
  result: string | null;
}

/** Seen Ready this recently = still Ready (the radars scan at least once a minute). */
const STILL_READY_MS = 2 * 60_000;
const signals = new Map<string, Stored>();
/** Null until startTodaySignals: tests and scripts never touch the running app's file. */
let storeFile: string | null = null;

function save(): void {
  if (!storeFile) return;
  try {
    mkdirSync(path.dirname(storeFile), { recursive: true });
    writeFileSync(`${storeFile}.tmp`, JSON.stringify([...signals.values()]));
    renameSync(`${storeFile}.tmp`, storeFile);
  } catch (error) {
    logger.warn({ error }, "Today's Ready signals not saved - a restart now would forget them");
  }
}

/** Loads today's signals. Call once, before the radars start. */
export function startTodaySignals(file = path.resolve("storage/today-signals.json"), now = Date.now()): void {
  storeFile = file;
  try {
    const rows = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Stored[]) : [];
    const day = istDateKey(new Date(now));
    for (const s of rows) if (s?.day === day && s.id.startsWith(`${day}|OPTION|`) && Array.isArray(s.legs) && s.legs.length) signals.set(s.id, s);
  } catch (error) {
    logger.warn({ error }, "Today's Ready signals could not be read - starting an empty list");
  }
}

/** Called on every scan that finds the setup Ready; only its first time today (per contract) sets the price and time. */
export function recordReady(s: TodaySignal, now = Date.now()): void {
  const day = istDateKey(new Date(now));
  const id = `${day}|OPTION|${s.symbol}|${s.label}|${s.contract}`;
  const known = signals.get(id);
  if (known) { known.lastReadyAt = now; return; }
  for (const [key, old] of signals) if (old.day !== day) signals.delete(key);
  signals.set(id, { ...s, id, day, shownAt: now, lastReadyAt: now });
  save();
}

/** Today's list, newest first. */
export async function todayReadySignals(quoteOf: (key: string) => Promise<BookQuote | null>, now = Date.now()): Promise<TodaySignalDto[]> {
  const day = istDateKey(new Date(now));
  const rows = [...signals.values()].filter((s) => s.day === day).sort((a, b) => b.shownAt - a.shownAt);
  return Promise.all(rows.map(async (s) => {
    const quotes = new Map<string, BookQuote | null>();
    for (const leg of s.legs) quotes.set(leg.key, await quoteOf(leg.key).catch(() => null));
    return {
      id: s.id, kind: "OPTION" as const, symbol: s.symbol, label: s.label, contract: s.contract, lotSize: s.legs[0].lotSize, shownAt: new Date(s.shownAt).toISOString(),
      ready: now - s.lastReadyAt < STILL_READY_MS, pnl: todayNetPnl(s.legs, (key) => quotes.get(key), day), target: null, stop: null, link: s.link ?? null, result: null,
    };
  }));
}

/** Today's stored futures signals as list rows. `readyNow` holds `SYMBOL|PROFILE|SIDE` of the futures Ready at this moment. */
export async function todayFutures(rows: SignalRow[], readyNow: Set<string>, quoteOf: (key: string) => Promise<BookQuote | null>, now = Date.now()): Promise<TodaySignalDto[]> {
  const day = istDateKey(new Date(now));
  return Promise.all(rows.map(async (r) => {
    const side = r.direction === "SELL" ? "SELL" as const : "BUY" as const;
    let pnl: number | null = null;
    if (r.isFinal) pnl = r.netPnl === null ? null : Math.round((r.netPnl / (r.lots || 1)) * 100) / 100;
    else if (r.entryPrice !== null) {
      const quote = await quoteOf(r.instrumentKey).catch(() => null);
      pnl = todayNetPnl([{ key: r.instrumentKey, action: side, entry: r.entryPrice, lotSize: r.lotSize, product: "FUTURE", exchange: r.instrumentKey.startsWith("BSE") ? "BSE" : "NSE" }], () => quote, day);
    }
    return {
      id: r.id, kind: "FUTURE" as const, symbol: r.instrument, label: `${r.profile[0]}${r.profile.slice(1).toLowerCase()} ${side}`, contract: r.contract, lotSize: r.lotSize, shownAt: r.issuedAt,
      ready: !r.isFinal && readyNow.has(`${r.instrument}|${r.profile}|${side}`), pnl, target: r.target1, stop: r.stopLoss,
      link: `/futures/radar/${r.profile}/${encodeURIComponent(r.instrument)}`, result: r.isFinal ? r.outcome : r.entryPrice === null ? "ENTRY_PENDING" : null,
    };
  }));
}

/** Test hook. */
export function clearTodaySignals(): void { signals.clear(); storeFile = null; }
