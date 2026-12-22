import { clearOptionChainCaches } from "./optionChain.service.js";
/**
 * Syncs the Instrument table from Upstox's published instrument master
 * file. Run manually via `npm run seed:instruments`, and periodically by
 * server.ts (contracts expire and new ones list regularly, so this isn't a
 * one-time thing) - see instrumentSyncIntervalMs in config/env.ts.
 */
import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import axios from "axios";
import type { InstrumentType, OptionType } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";

const INSTRUMENT_MASTER_URL =
  "https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz";

// The tracked indices (SENSEX trades on BSE: BSE_INDEX|SENSEX, options on BSE_FO), plus the full current NIFTY 50 constituent list
// (50 stocks, sourced from NSE/niftyindices.com - re-verify periodically,
// since index rebalancing and corporate actions change these tickers, e.g.
// Tata Motors' demerger changed its NIFTY-included ticker to TMPV).
const TRACKED_UNDERLYINGS = [
  "NIFTY",
  "BANKNIFTY",
  "FINNIFTY",
  "SENSEX",
  // Not a stock/index we display in the watchlist, but a required input for
  // the market regime engine's volatility classification (Phase 2).
  "INDIA VIX",
  "ADANIENT",
  "ADANIPORTS",
  "APOLLOHOSP",
  "ASIANPAINT",
  "AXISBANK",
  "BAJAJ-AUTO",
  "BAJFINANCE",
  "BAJAJFINSV",
  "BEL",
  "BHARTIARTL",
  "CIPLA",
  "COALINDIA",
  "DRREDDY",
  "EICHERMOT",
  "ETERNAL",
  "GRASIM",
  "HCLTECH",
  "HDFCBANK",
  "HDFCLIFE",
  "HINDALCO",
  "HINDUNILVR",
  "ICICIBANK",
  "INDIGO",
  "INFY",
  "ITC",
  "JIOFIN",
  "JSWSTEEL",
  "KOTAKBANK",
  "LT",
  "M&M",
  "MARUTI",
  "MAXHEALTH",
  "NESTLEIND",
  "NTPC",
  "ONGC",
  "POWERGRID",
  "RELIANCE",
  "SBILIFE",
  "SHRIRAMFIN",
  "SBIN",
  "SUNPHARMA",
  "TCS",
  "TATACONSUM",
  "TMPV",
  "TATASTEEL",
  "TECHM",
  "TITAN",
  "TRENT",
  "ULTRACEMCO",
  "WIPRO",
];

interface UpstoxInstrumentMasterEntry {
  instrument_key: string;
  exchange: string;
  trading_symbol: string;
  name: string;
  instrument_type: string;
  segment: string;
  expiry?: number;
  strike_price?: number;
  lot_size?: number;
  tick_size?: number;
}

function mapInstrumentType(entry: UpstoxInstrumentMasterEntry): InstrumentType | null {
  if (entry.instrument_type === "EQ") return "EQUITY";
  if (entry.instrument_type === "FUT") return "FUTURE";
  if (entry.instrument_type === "CE" || entry.instrument_type === "PE") return "OPTION";
  if (entry.segment?.includes("INDEX")) return "INDEX";
  return null;
}

/**
 * EQUITY/INDEX trading symbols are the ticker itself, so they must match
 * exactly - `startsWith` would also match unrelated instruments whose
 * ticker happens to begin with a tracked name (e.g. the "NIFTYBEES" ETF,
 * "ITCHOTELS", "LTFOODS" all start with a tracked symbol but aren't it).
 *
 * FUTURE/OPTION trading symbols legitimately embed the underlying plus
 * expiry/strike/CE-PE, space-delimited (e.g. "NIFTY 24200 CE 15 SEP 26"),
 * so those need a prefix match to identify which underlying a contract
 * belongs to - but a bare `startsWith` still isn't safe: "NIFTY FPI 150"
 * (a *different*, real NSE index) has options named
 * "NIFTYFPI 1300 CE 29 SEP 26", which also starts with the literal string
 * "NIFTY". Requiring the underlying to be followed by a space closes that
 * gap without losing genuine matches.
 */
function findUnderlying(
  entry: UpstoxInstrumentMasterEntry,
  instrumentType: InstrumentType
): string | undefined {
  if (instrumentType === "EQUITY" || instrumentType === "INDEX") {
    return TRACKED_UNDERLYINGS.find((symbol) => entry.trading_symbol === symbol);
  }

  return TRACKED_UNDERLYINGS.find((symbol) => entry.trading_symbol.startsWith(`${symbol} `));
}

const gunzipAsync = promisify(gunzip);
const BATCH_SIZE = 500;
/** A sync must match at least this share of the instruments active before it, or it is not applied. */
const MIN_MATCHED_SHARE = 0.5;
const DEADLOCK_RETRIES = 3;

/** PostgreSQL deadlock (40P01) / Prisma write conflict (P2034): another writer held the same rows - safe to retry. */
export function isDeadlock(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | null;
  return e?.code === "P2034" || /40P01|deadlock detected/i.test(e?.message ?? "");
}

export async function withDeadlockRetry<T>(run: () => Promise<T>, retries = DEADLOCK_RETRIES, pauseMs = 1_000): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= retries || !isDeadlock(error)) throw error;
      logger.warn({ attempt: attempt + 1 }, "Instrument sync batch deadlocked - retrying");
      await new Promise((resolve) => setTimeout(resolve, pauseMs * (attempt + 1)));
    }
  }
}

export interface InstrumentSyncResult {
  fetchedTotal: number;
  matchedCount: number;
}

/**
 * Downloads the current instrument master, upserts every matching row as
 * active, then deactivates every previously-active row that is no longer
 * present (an expired option/future, a delisted stock). Retiring last, in one
 * statement, means a sync that fails part-way never empties the live list.
 */
export async function syncInstruments(): Promise<InstrumentSyncResult> {
  logger.info(`Downloading Upstox instrument master from ${INSTRUMENT_MASTER_URL}`);

  const response = await axios.get<Buffer>(INSTRUMENT_MASTER_URL, {
    responseType: "arraybuffer",
    timeout: 60_000,
  });

  // Async: the ~70 MB unzip runs on libuv's thread pool instead of freezing requests and the live feed.
  const json = (await gunzipAsync(response.data)).toString("utf-8");
  const entries = JSON.parse(json) as UpstoxInstrumentMasterEntry[];

  const classified = entries
    .map((entry) => {
      const instrumentType = mapInstrumentType(entry);
      if (!instrumentType) return null;

      const underlying = findUnderlying(entry, instrumentType);
      if (!underlying) return null;

      return { entry, instrumentType, underlying };
    })
    .filter(
      (
        row
      ): row is { entry: UpstoxInstrumentMasterEntry; instrumentType: InstrumentType; underlying: string } =>
        row !== null
    );

  logger.info({ matched: classified.length, total: entries.length }, "Filtered instrument master");

  const rows = classified.map(({ entry, instrumentType, underlying }) => ({
    instrumentKey: entry.instrument_key,
    symbol: entry.trading_symbol,
    name: entry.name,
    exchange: entry.exchange,
    instrumentType,
    underlyingSymbol: underlying,
    expiry: entry.expiry ? new Date(entry.expiry) : null,
    strike: entry.strike_price ? entry.strike_price : null,
    optionType: (entry.instrument_type === "CE" || entry.instrument_type === "PE"
      ? entry.instrument_type
      : null) as OptionType | null,
    lotSize: entry.lot_size ?? 1,
    tickSize: entry.tick_size ?? 0.05,
    isActive: true,
  }));

  // A download that lost most of the list must not retire the instruments it left out.
  const activeBefore = await prisma.instrument.count({ where: { isActive: true } });
  if (rows.length === 0 || rows.length < activeBefore * MIN_MATCHED_SHARE) {
    throw new Error(`Instrument master matched only ${rows.length} rows against ${activeBefore} active - not applied`);
  }

  // Upsert (re-activate) first, retire last: a sync that stops part-way leaves the previous list active. The old order -
  // deactivate everything, then re-activate in batches - left 27 of 1,595 futures and 0 indices active for hours when a
  // batch deadlocked (22 Dec 2026), and nothing re-synced it because the surviving rows looked fresh.
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const batch = rows.slice(i, i + BATCH_SIZE);
    await withDeadlockRetry(() =>
      prisma.$transaction(
        batch.map((row) =>
          prisma.instrument.upsert({
            where: { instrumentKey: row.instrumentKey },
            create: row,
            update: row,
          })
        )
      )
    );
  }

  // Retire what the master no longer lists (an expired contract, a delisted stock) in one statement.
  const keys = rows.map((row) => row.instrumentKey);
  const retired = await withDeadlockRetry(() =>
    // An anti-join hashes the ~16k keys (27 ms); NOT (key = ANY(array)) compared them row by row (2 s).
    prisma.$executeRaw`UPDATE "Instrument" i SET "isActive" = false WHERE i."isActive"
      AND NOT EXISTS (SELECT 1 FROM unnest(${keys}::text[]) AS k(key) WHERE k.key = i."instrumentKey")`
  );
  logger.info({ retired }, "Instruments no longer listed were deactivated");

  logger.info({ count: rows.length }, "Instrument sync complete");

  // New/expired contracts: drop cached chain instrument lists.
  clearOptionChainCaches();
  for (const listener of syncListeners) {
    try {
      await listener();
    } catch (error) {
      logger.warn({ error }, "Instrument sync listener failed");
    }
  }
  return { fetchedTotal: entries.length, matchedCount: rows.length };
}

/** Run after every successful sync (server.ts: resubscribe the live feed, drop the radar universe cache). */
const syncListeners = new Set<() => void | Promise<void>>();
export function onInstrumentsSynced(listener: () => void | Promise<void>): () => void {
  syncListeners.add(listener);
  return () => syncListeners.delete(listener);
}

let syncInFlight: Promise<InstrumentSyncResult> | null = null;
/** The last sync failed: the next hourly check runs again instead of trusting the stored rows' freshness. */
let lastSyncFailed = false;

/** One download at a time - a second caller waits for the sync already running. */
export function runInstrumentSync(): Promise<InstrumentSyncResult> {
  syncInFlight ??= syncInstruments()
    .then(
      (result) => {
        lastSyncFailed = false;
        return result;
      },
      (error: unknown) => {
        lastSyncFailed = true;
        throw error;
      }
    )
    .finally(() => {
      syncInFlight = null;
    });
  return syncInFlight;
}

/** Test hook. */
export function resetInstrumentSyncState(): void {
  lastSyncFailed = false;
  syncInFlight = null;
}

/**
 * Sync when the instrument list is empty (a fresh database) or older than `maxAgeMs`. The master file is public -
 * it needs no Upstox login - so this runs at startup and on an hourly check instead of only on a 24-hour timer
 * (which a restart resets, so a dev server that restarts often would never sync). Freshness is read from the
 * database, so restarts don't re-download an up-to-date list. Returns whether a sync ran.
 */
export async function ensureInstrumentsFresh(maxAgeMs: number, now = Date.now()): Promise<boolean> {
  const latest = await prisma.instrument.aggregate({ where: { isActive: true }, _max: { updatedAt: true }, _count: { _all: true } });
  const count = latest._count._all;
  const updatedAt = latest._max.updatedAt?.getTime() ?? 0;
  if (count > 0 && now - updatedAt < maxAgeMs && !lastSyncFailed) return false;
  logger.info(
    { count, lastSyncedAt: latest._max.updatedAt ?? null },
    count === 0 ? "Instrument list is empty - syncing now" : lastSyncFailed ? "Last instrument sync failed - retrying now" : "Instrument list is stale - syncing now"
  );
  await runInstrumentSync();
  return true;
}
