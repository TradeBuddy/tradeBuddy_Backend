import { trackJob } from "../utils/stallWatch.js";
import * as snapshotRepository from "../repositories/opportunitySnapshot.repository.js";
import { HISTORY_ROW_CAP, type HistorySnapshotRow } from "../repositories/opportunitySnapshot.repository.js";
import { logger } from "../utils/logger.js";
import { STRATEGY_LABELS } from "./strategyCatalog.js";
import { isSchemaCurrent } from "./schemaState.js";
import { SIGNAL_STRATEGIES, type SignalStrategyId } from "./candleSignals.js";
import { TIMEFRAME_KEYS, TRADER_RULES, intervalLabel, traderTypesFor } from "./traderProfile.js";
import type { TraderType } from "@prisma/client";
import type { Timeframe } from "./traderProfile.js";

/**
 * Signal history for the radar page: every setup the radar raised in a window - including the ones that came
 * and went between two looks at the screen - with when it appeared, how long it lasted, why it ended, and
 * (once its expiry has passed) its paper result. One entry per setup: legacy rows repeat a setup every few
 * seconds, and counting those would make one trade look like hundreds.
 */

export type SignalState = "LIVE" | "ENDED";
/** Why an ended setup left the radar: ran to expiry and settled, expired awaiting its result, its invalidation level
 * broke, new strikes replaced it, or it stopped qualifying. */
export type PastCategory = "COMPLETED" | "EXPIRED" | "INVALIDATED" | "REPLACED" | "NO_LONGER_SUITABLE";
export type SignalOutcome = "WIN" | "LOSS" | "FLAT" | "PENDING";

export interface SignalHistoryItem {
  id: string;
  symbol: string;
  strategy: string;
  strategyLabel: string;
  version: number;
  /** The setup's last lifecycle status (READY, WATCH, WEAKENING...). */
  status: string;
  modelFit: number;
  firstSeenAt: string;
  lastSeenAt: string;
  /** Minutes from first seen to ended (or to last seen while live). */
  liveMinutes: number;
  state: SignalState;
  endedAt: string | null;
  endReason: string | null;
  expiry: string;
  netPremium: number;
  maxLoss: number | null;
  maxProfit: number | null;
  probabilityOfProfit: number | null;
  outcome: SignalOutcome;
  /** Paper result: 1 lot held to expiry, before charges. Null until settled. */
  pnl: number | null;
  /** Best and worst the expiry payoff reached at the daily highs/lows while it was open (approximate). */
  bestPnl: number | null;
  worstPnl: number | null;
  /** Why it ended; null while still live. */
  category: PastCategory | null;
  /** The model's expected P&L after costs per lot when it was detected - an expectation, never a result. Null when not recorded (older setups). */
  expectedNetEdge: number | null;
  /** The setup as detected (Past tab pages only): its legs and prices, breakevens, the reward ratio, spot and market read. */
  legs?: PastLeg[];
  breakevens?: number[];
  riskRewardRatio?: number | null;
  spotAtDetection?: number | null;
  market?: { condition: string; sentiment: string } | null;
  eventName?: string | null;
}

export interface PastLeg {
  action: "BUY" | "SELL";
  optionType: string;
  strike: number;
  expiry: string;
  /** Per-unit price when detected (the entry it would have used). */
  price: number | null;
  lotSize: number | null;
}

export interface TrackRecord {
  settled: number;
  wins: number;
  losses: number;
  flat: number;
  /** Wins over decisive (win + loss) results; null with none. */
  winRatePercent: number | null;
  totalPnl: number;
  avgPnl: number | null;
  bestPnl: number | null;
  worstPnl: number | null;
  /** Gross profit / gross loss; null when nothing was lost. */
  profitFactor: number | null;
  byStrategy: Array<{ strategy: string; strategyLabel: string; settled: number; winRatePercent: number | null; totalPnl: number; avgPnl: number | null }>;
  /**
   * Settled directional setups split by how they fit each trader timeframe's closed-candle buy/sell signal when
   * they appeared - whether holding "against" setups at Watch helps. Every timeframe, recorded or not.
   */
  byTimeframe: TimeframeFitRecord[];
  /**
   * Settled directional setups split by what each trader type's timeframes said when they appeared (BUY / WATCH /
   * AVOID) - whether following a profile's holds would have helped, measured on paper results.
   */
  byProfile: ProfileVerdictRecord[];
  basis: string;
}

export interface FitStats {
  settled: number;
  winRatePercent: number | null;
  totalPnl: number;
  avgPnl: number | null;
}

export interface ProfileVerdictRecord {
  traderType: TraderType;
  label: string;
  buy: FitStats;
  watch: FitStats;
  avoid: FitStats;
}

export interface TimeframeFitRecord {
  /** "5minute:supertrend" - an entry timeframe + trigger, as the radar's timeframeSignal reads it. */
  key: string;
  /** "5m Supertrend". */
  label: string;
  /** Trader types reading the market on it. */
  traderTypes: string[];
  agrees: FitStats;
  against: FitStats;
}

export interface SignalHistory {
  window: { from: string; to: string; days: number };
  /** Distinct setups in the window (before the filters and the limit). */
  totalSignals: number;
  signals: SignalHistoryItem[];
  /** Setups matching every filter (before paging). */
  total: number;
  /** Paged mode only. */
  page: number | null;
  pageSize: number | null;
  /** Ended setups per category within the stock and date filters - counts for the category chips. */
  categoryCounts: Record<PastCategory, number>;
  /** Past tab pages: ended setups per stock and per strategy, for its dropdowns (each ignores its own pick). */
  symbolCounts?: Record<string, number>;
  strategyCounts?: Record<string, number>;
  /** Null on the Past tab's paged reads (served by the database, without the whole window). */
  trackRecord: TrackRecord | null;
  /**
   * Set when the read hit its row cap: only setups first seen from this instant on were loaded, so anything older in
   * the requested window is missing. Null = the whole window is here.
   */
  partialFrom: string | null;
}

export interface SignalHistoryQuery {
  days: number;
  symbol?: string;
  symbols?: string[];
  state?: SignalState;
  outcome?: SignalOutcome;
  category?: PastCategory;
  from?: string;
  to?: string;
  sort?: "NEWEST" | "OLDEST" | "SYMBOL";
  /** Search: a stock prefix or a strategy name ("tc", "bull call"). */
  q?: string;
  /** The Past tab's dropdowns: only these stocks (within the viewer's), only this strategy. */
  only?: string[];
  strategy?: string;
  /** The viewer's own Radar baseline (Configurations), so Past counts what their Radar would have shown. */
  minFit?: number;
  strategies?: string[];
  markets?: string[];
  page?: number;
  pageSize?: number;
  limit: number;
}

/** Why an ended setup ended, from its lifecycle record (radar.service persistInvalidation's reasons); null while live. */
export function pastCategory(item: Pick<SignalHistoryItem, "state" | "status" | "endReason" | "outcome">): PastCategory | null {
  if (item.state === "LIVE") return null;
  const reason = item.endReason ?? "";
  if (reason.startsWith("Strikes re-selected")) return "REPLACED";
  if (reason.startsWith("Invalidation level hit")) return "INVALIDATED";
  if (item.status === "EXPIRED" || reason === "Reached expiry") return item.outcome === "PENDING" ? "EXPIRED" : "COMPLETED";
  return "NO_LONGER_SUITABLE";
}

const IST_MS = 330 * 60_000;
/** Start of an IST calendar day, as an instant. */
const istDayStart = (day: string) => Date.parse(`${day}T00:00:00.000Z`) - IST_MS;

const BASIS = "Paper results: 1 lot, held to expiry, payoff at the expiry-day close, before charges. Signals that ended early are settled too - what taking them would have done. Not live trades, and not a promise of future results.";
const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
const round2 = (value: number) => Math.round(value * 100) / 100;
const settledOutcome = (status: string): SignalOutcome => (status === "WIN" ? "WIN" : status === "LOSS" ? "LOSS" : status === "EXPIRED" ? "FLAT" : "PENDING");
/**
 * Lifecycle rows are one row per setup version already (versions restart at 1 once a setup's state is gone, so
 * key + version alone would merge setups weeks apart). Legacy rows (no prediction key) repeat one setup every few
 * seconds and collapse by underlying, strategy and expiry.
 */
const setupKey = (row: HistorySnapshotRow) => (row.predictionKey ? row.id : `${row.underlyingSymbol}|${row.strategy}|${row.expiry.toISOString()}`);

/** Rows turned into one item per setup, newest first - the costly part, done once per database read and cached. */
export interface PreparedHistory {
  items: SignalHistoryItem[];
  fitsById: Map<string, (Record<string, unknown> & { profiles?: Record<string, { verdict?: string }> }) | null | undefined>;
  /** items[i].firstSeenAt as epoch ms - parsed once, not per request. */
  firstSeenMs: number[];
  /** The oldest row's time when the read hit its row cap (older rows weren't loaded); null when it's complete. */
  truncatedBeforeMs?: number | null;
  trackRecords: Map<number, TrackRecord>;
}

/** Newest first; one scan's setups (same instant) by id, so the order never changes between reads. */
const newestFirst = (a: Pick<SignalHistoryItem, "firstSeenAt" | "id">, b: Pick<SignalHistoryItem, "firstSeenAt" | "id">) =>
  b.firstSeenAt.localeCompare(a.firstSeenAt) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

export function prepareSignalHistory(rows: HistorySnapshotRow[], now: number): PreparedHistory {
  // Newest row per setup carries its latest state; the earliest row gives when it first appeared.
  const groups = new Map<string, { latest: HistorySnapshotRow; firstSeen: number; lastSeen: number }>();
  for (const row of rows) {
    const key = setupKey(row);
    const seen = (row.lastValidatedAt ?? row.generatedAt).getTime();
    const group = groups.get(key);
    if (!group) groups.set(key, { latest: row, firstSeen: row.generatedAt.getTime(), lastSeen: seen });
    else {
      if (row.generatedAt > group.latest.generatedAt) group.latest = row;
      group.firstSeen = Math.min(group.firstSeen, row.generatedAt.getTime());
      group.lastSeen = Math.max(group.lastSeen, seen);
    }
  }

  const items: SignalHistoryItem[] = [...groups.values()].map(({ latest: row, firstSeen, lastSeen }) => toItem(row, firstSeen, lastSeen, now));
  // One radar scan saves many setups at the same instant - the id keeps their order fixed, so pages never shift.
  items.sort(newestFirst);
  const fitsById: PreparedHistory["fitsById"] = new Map([...groups.values()].map(({ latest }) => [latest.id, latest.timeframeFits as (Record<string, unknown> & { profiles?: Record<string, { verdict?: string }> }) | null | undefined]));
  return { items, fitsById, firstSeenMs: items.map((item) => Date.parse(item.firstSeenAt)), trackRecords: new Map() };
}

/** One setup's history entry from its newest row, when it first appeared and when it was last seen. */
function toItem(row: HistorySnapshotRow, firstSeen: number, lastSeen: number, now: number): SignalHistoryItem {
    const ended = row.invalidatedAt !== null || ["INVALIDATED", "EXPIRED"].includes(row.status) || row.expiry.getTime() <= now;
    const endedAt = row.invalidatedAt?.getTime() ?? (ended ? Math.min(row.expiry.getTime(), Math.max(lastSeen, firstSeen)) : null);
    const outcome = settledOutcome(row.outcomeStatus);
    const item: SignalHistoryItem = {
      id: row.id,
      symbol: row.underlyingSymbol,
      strategy: row.strategy,
      strategyLabel: STRATEGY_LABELS[row.strategy as keyof typeof STRATEGY_LABELS] ?? row.strategy,
      version: row.version,
      status: row.status,
      modelFit: round2(row.score),
      firstSeenAt: new Date(firstSeen).toISOString(),
      lastSeenAt: new Date(lastSeen).toISOString(),
      liveMinutes: Math.max(0, Math.round(((endedAt ?? lastSeen) - firstSeen) / 60_000)),
      state: ended ? "ENDED" : "LIVE",
      endedAt: endedAt !== null ? new Date(endedAt).toISOString() : null,
      endReason: row.invalidationReason ?? (ended && row.expiry.getTime() <= now ? "Reached expiry" : null),
      expiry: row.expiry.toISOString().slice(0, 10),
      netPremium: Number(row.netPremium),
      maxLoss: num(row.maxLoss),
      maxProfit: num(row.maxProfit),
      probabilityOfProfit: row.probabilityOfProfit,
      outcome,
      pnl: outcome === "PENDING" ? null : num(row.realizedPnl),
      bestPnl: outcome === "PENDING" ? null : num(row.maxFavourableExcursion),
      worstPnl: outcome === "PENDING" ? null : num(row.maxAdverseExcursion) === null ? null : -Number(row.maxAdverseExcursion),
      category: null,
      expectedNetEdge: num(row.expectedNetEdge),
    };
    item.category = pastCategory(item);
    if (row.legs !== undefined) Object.assign(item, detailOf(row));
    return item;
}

/** The detail columns of a Past row - only when they were read (a page, not a whole window). */
function detailOf(row: HistorySnapshotRow): Pick<SignalHistoryItem, "legs" | "breakevens" | "riskRewardRatio" | "spotAtDetection" | "market" | "eventName"> {
  const legs = Array.isArray(row.legs) ? (row.legs as Array<Record<string, unknown>>) : [];
  return {
    legs: legs.map((leg) => ({
      action: leg.action === "SELL" ? "SELL" : "BUY",
      optionType: String(leg.optionType ?? ""),
      strike: Number(leg.strike ?? 0),
      expiry: String(leg.expiry ?? "").slice(0, 10),
      price: num(leg.entryPrice ?? leg.ltp),
      lotSize: num(leg.lotSize),
    })),
    breakevens: Array.isArray(row.breakevens) ? (row.breakevens as unknown[]).map(Number).filter(Number.isFinite) : [],
    riskRewardRatio: row.riskRewardRatio ?? null,
    spotAtDetection: num(row.spotPriceAtGeneration),
    market: row.regimeCondition ? { condition: row.regimeCondition, sentiment: row.regimeSentiment ?? "" } : null,
    eventName: row.eventName ?? null,
  };
}

/** Strategies whose name or label contains the search ("bull call" -> BULL_CALL_SPREAD). */
function strategiesMatching(search: string): string[] {
  const text = search.trim().toLowerCase();
  if (text.length < 3) return [];
  return Object.entries(STRATEGY_LABELS).filter(([id, name]) => name.toLowerCase().includes(text) || id.toLowerCase().includes(text.replace(/[\s-]+/g, "_"))).map(([id]) => id);
}

export function buildSignalHistory(rows: HistorySnapshotRow[], query: SignalHistoryQuery, now: number): SignalHistory {
  return querySignalHistory(prepareSignalHistory(rows, now), query, now);
}

/** The track record over a set of setups - memoised per prepared window and minute, it covers thousands of setups. */
function trackRecordFor(prepared: PreparedHistory, since: number | undefined): TrackRecord {
  const memoKey = since === undefined ? -1 : Math.floor(since / 60_000);
  const memo = prepared.trackRecords.get(memoKey);
  if (memo) return memo;
  const { fitsById } = prepared;
  const items = since === undefined ? prepared.items : prepared.items.filter((_, i) => prepared.firstSeenMs[i] >= since);
  const settled = items.filter((item) => item.outcome !== "PENDING" && item.pnl !== null);
  const summarize = (list: SignalHistoryItem[]) => {
    const wins = list.filter((item) => item.outcome === "WIN").length;
    const losses = list.filter((item) => item.outcome === "LOSS").length;
    const totalPnl = round2(list.reduce((sum, item) => sum + item.pnl!, 0));
    return { wins, losses, totalPnl, winRatePercent: wins + losses ? Math.round((wins / (wins + losses)) * 1000) / 10 : null, avgPnl: list.length ? round2(totalPnl / list.length) : null };
  };
  const all = summarize(settled);
  const grossProfit = settled.filter((item) => item.pnl! > 0).reduce((sum, item) => sum + item.pnl!, 0);
  const grossLoss = -settled.filter((item) => item.pnl! < 0).reduce((sum, item) => sum + item.pnl!, 0);
  const strategies = [...new Set(settled.map((item) => item.strategy))];
  // One pass over the settled setups, bucketed by each timeframe's fit and each profile's verdict.
  const buckets = new Map<string, SignalHistoryItem[]>();
  const add = (key: string, item: SignalHistoryItem) => {
    const list = buckets.get(key);
    if (list) list.push(item);
    else buckets.set(key, [item]);
  };
  for (const item of settled) {
    const fits = fitsById.get(item.id);
    if (!fits) continue;
    for (const key of TIMEFRAME_KEYS) if (typeof fits[key] === "string") add(`tf|${key}|${fits[key] as string}`, item);
    for (const [traderType, profile] of Object.entries(fits.profiles ?? {})) if (profile?.verdict) add(`pf|${traderType}|${profile.verdict}`, item);
  }
  const bucketStats = (key: string): FitStats => {
    const list = buckets.get(key) ?? [];
    const { winRatePercent, totalPnl, avgPnl } = summarize(list);
    return { settled: list.length, winRatePercent, totalPnl, avgPnl };
  };
  const trackRecord: TrackRecord = {
    settled: settled.length,
    wins: all.wins,
    losses: all.losses,
    flat: settled.length - all.wins - all.losses,
    winRatePercent: all.winRatePercent,
    totalPnl: all.totalPnl,
    avgPnl: all.avgPnl,
    bestPnl: settled.length ? Math.max(...settled.map((item) => item.pnl!)) : null,
    worstPnl: settled.length ? Math.min(...settled.map((item) => item.pnl!)) : null,
    profitFactor: grossLoss > 0 ? round2(grossProfit / grossLoss) : null,
    byStrategy: strategies
      .map((strategy) => {
        const list = settled.filter((item) => item.strategy === strategy);
        const stats = summarize(list);
        return { strategy, strategyLabel: list[0].strategyLabel, settled: list.length, winRatePercent: stats.winRatePercent, totalPnl: stats.totalPnl, avgPnl: stats.avgPnl };
      })
      .sort((a, b) => b.settled - a.settled || a.strategy.localeCompare(b.strategy)),
    byTimeframe: TIMEFRAME_KEYS.map((key) => {
      const [interval, strategy] = key.split(":") as [Timeframe, SignalStrategyId];
      return { key, label: `${intervalLabel(interval)} ${SIGNAL_STRATEGIES[strategy].label}`, traderTypes: traderTypesFor(key).map((type) => TRADER_RULES[type].label), agrees: bucketStats(`tf|${key}|AGREES`), against: bucketStats(`tf|${key}|AGAINST`) };
    }),
    byProfile: (Object.keys(TRADER_RULES) as TraderType[]).map((traderType) => {
      return { traderType, label: TRADER_RULES[traderType].label, buy: bucketStats(`pf|${traderType}|BUY`), watch: bucketStats(`pf|${traderType}|WATCH`), avoid: bucketStats(`pf|${traderType}|AVOID`) };
    }),
    basis: BASIS,
  };
  prepared.trackRecords.set(memoKey, trackRecord);
  return trackRecord;
}

/**
 * The response for one request from prepared items - filters, counts, sort and the page. `since` narrows a wider
 * cached window to the requested one (setups first seen from then on), so one read serves every narrower window.
 */
export function querySignalHistory(prepared: PreparedHistory, query: SignalHistoryQuery, now: number, since?: number): SignalHistory {
  const trackRecord = trackRecordFor(prepared, since);

  const symbol = query.symbol?.toUpperCase();
  const symbols = query.symbols ? new Set(query.symbols) : null;
  const scope = marketScope(query.markets);
  const strategies = query.strategies ? new Set(query.strategies) : null;
  const searchStrategies = query.q ? new Set(strategiesMatching(query.q)) : null;
  const onlyStocks = query.only?.length ? new Set(query.only) : null;
  const inBaseline = (item: SignalHistoryItem) =>
    (!onlyStocks || onlyStocks.has(item.symbol)) &&
    (!query.strategy || item.strategy === query.strategy) &&
    (!query.q || item.symbol.startsWith(query.q.trim().toUpperCase()) || searchStrategies!.has(item.strategy)) &&
    (!query.minFit || item.modelFit >= query.minFit) &&
    (!strategies || strategies.has(item.strategy)) &&
    (!scope || (scope.only ? scope.only.includes(item.symbol) : !scope.exclude.includes(item.symbol)));
  const fromMs = query.from ? istDayStart(query.from) : null;
  const toMs = query.to ? istDayStart(query.to) + 86_400_000 : null;
  const lowest = Math.max(since ?? -Infinity, fromMs ?? -Infinity);
  const scoped = prepared.items.filter((item, i) => {
    const seen = prepared.firstSeenMs[i];
    return seen >= lowest && (toMs === null || seen < toMs) && (!symbol || item.symbol === symbol) && (!symbols || symbols.has(item.symbol)) && inBaseline(item);
  });
  const categoryCounts: Record<PastCategory, number> = { COMPLETED: 0, EXPIRED: 0, INVALIDATED: 0, REPLACED: 0, NO_LONGER_SUITABLE: 0 };
  for (const item of scoped) if (item.category) categoryCounts[item.category]++;
  const filtered = scoped.filter((item) => (!query.state || item.state === query.state) && (!query.outcome || item.outcome === query.outcome) && (!query.category || item.category === query.category));
  if (query.sort === "OLDEST") filtered.sort((a, b) => newestFirst(b, a));
  else if (query.sort === "SYMBOL") filtered.sort((a, b) => a.symbol.localeCompare(b.symbol) || newestFirst(a, b));
  const paged = query.page !== undefined;
  const pageSize = query.pageSize ?? 25;
  const windowDays = fromMs !== null ? Math.max(1, Math.round(((toMs ?? now) - fromMs) / 86_400_000)) : query.days;
  return {
    window: { from: new Date(fromMs ?? now - query.days * 86_400_000).toISOString(), to: new Date(toMs ?? now).toISOString(), days: windowDays },
    totalSignals: since === undefined ? prepared.items.length : prepared.firstSeenMs.filter((ms) => ms >= since).length,
    signals: paged ? filtered.slice(((query.page as number) - 1) * pageSize, (query.page as number) * pageSize) : filtered.slice(0, query.limit),
    total: filtered.length,
    page: paged ? (query.page as number) : null,
    pageSize: paged ? pageSize : null,
    categoryCounts,
    trackRecord,
    partialFrom: prepared.truncatedBeforeMs != null && prepared.truncatedBeforeMs > lowest ? new Date(prepared.truncatedBeforeMs).toISOString() : null,
  };
}

/** The tradable indices - every other underlying is the "STOCKS" market. */
const INDEX_SYMBOLS = ["NIFTY", "BANKNIFTY", "FINNIFTY", "SENSEX"];

/** Preferred markets as symbol rules: only some indices, or everything but the indices left out. Null = no restriction. */
function marketScope(markets: string[] | undefined): { only: string[] | null; exclude: string[] } | null {
  if (!markets || markets.length === 0) return null;
  if (markets.includes("STOCKS")) return { only: null, exclude: INDEX_SYMBOLS.filter((index) => !markets.includes(index)) };
  return { only: INDEX_SYMBOLS.filter((index) => markets.includes(index)), exclude: [] };
}

/** Lifecycle rows (one per setup) start here; a window reaching further back mixes in legacy rows that need merging. */
const LIFECYCLE_SINCE = Date.parse("2026-09-25T00:00:00.000+05:30");

/**
 * The Past tab: one page of ended setups and the counts, straight from the database - fast at any size, and filtered by
 * the viewer's stocks and Radar baseline. Short-lived per-query cache, since everyone opens the same default view.
 */
const PAST_FRESH_MS = 30_000;
const pastCache = new Map<string, { at: number; result: Promise<SignalHistory> }>();

async function getPastPage(query: SignalHistoryQuery, since: number, now: number): Promise<SignalHistory> {
  const toMs = query.to ? istDayStart(query.to) + 86_400_000 : null;
  const scope = marketScope(query.markets);
  let symbols = query.symbol ? [query.symbol.toUpperCase()] : query.symbols;
  if (scope?.only) symbols = symbols ? symbols.filter((item) => scope.only!.includes(item)) : scope.only;
  const pageSize = query.pageSize ?? 25;
  const page = query.page ?? 1;
  const { rows, total, totalInWindow, categoryCounts, symbolCounts, strategyCounts } = await snapshotRepository.findPastPage({
    from: new Date(since),
    to: toMs !== null ? new Date(toMs) : null,
    now: new Date(now),
    symbols,
    excludeSymbols: scope?.exclude,
    strategies: query.strategies,
    minScore: query.minFit,
    category: query.category,
    search: query.q,
    only: query.only,
    strategy: query.strategy,
    searchStrategies: query.q ? strategiesMatching(query.q) : undefined,
    sort: query.sort ?? "NEWEST",
    skip: (page - 1) * pageSize,
    take: pageSize,
    withFits: isSchemaCurrent(),
  });
  return {
    window: { from: new Date(since).toISOString(), to: new Date(toMs ?? now).toISOString(), days: Math.max(1, Math.round(((toMs ?? now) - since) / 86_400_000)) },
    totalSignals: totalInWindow,
    signals: rows.map((row) => toItem(row, row.generatedAt.getTime(), (row.lastValidatedAt ?? row.generatedAt).getTime(), now)),
    total,
    page,
    pageSize,
    categoryCounts,
    symbolCounts,
    strategyCounts,
    // The Past tab doesn't show it - computing it means reading the whole window, the very cost this path avoids.
    trackRecord: null,
    partialFrom: null,
  };
}

function cachedPastPage(query: SignalHistoryQuery, since: number, now: number): Promise<SignalHistory> {
  const key = JSON.stringify({ ...query, since: Math.floor(since / 60_000) });
  const hit = pastCache.get(key);
  if (hit && now - hit.at < PAST_FRESH_MS) return hit.result;
  const result = getPastPage(query, since, now);
  pastCache.set(key, { at: now, result });
  result.catch(() => pastCache.get(key)?.result === result && pastCache.delete(key));
  // Bounded: drop the oldest entries.
  if (pastCache.size > 500) for (const k of [...pastCache.keys()].slice(0, 100)) pastCache.delete(k);
  return result;
}

/**
 * Prepared history per loaded window. History moves slowly and the table is large, so:
 * - every read covers at least the last 30 days, and any cached window that starts early enough serves a narrower
 *   request (the Radar's 30-day track record and the Past tab's date range share one read);
 * - within FRESH_MS it's reused as is; until STALE_MS it's served at once while one background read refreshes it;
 * - concurrent requests for the same window wait on one read, never several.
 */
// Five minutes: history only changes as setups end, and each reload of a month is a heavy read on a small server.
const FRESH_MS = 5 * 60_000;
const STALE_MS = 15 * 60_000;
const MIN_WINDOW_MS = 30 * 86_400_000;
const MAX_ENTRIES = 4;
interface CacheEntry { start: number; at: number; prepared: PreparedHistory; refreshing?: Promise<CacheEntry> }
const cache = new Map<number, CacheEntry>();
const loading = new Map<number, Promise<CacheEntry>>();

function load(start: number, now: number): Promise<CacheEntry> {
  const pending = loading.get(start);
  if (pending) return pending;
  const promise = trackJob("signal-history-load", () => snapshotRepository.findSignalHistory(new Date(start), undefined, isSchemaCurrent()))
    .then((rows) => {
      const entry: CacheEntry = { start, at: now, prepared: prepareSignalHistory(rows, now) };
      if (rows.length >= HISTORY_ROW_CAP) {
        entry.prepared.truncatedBeforeMs = rows[rows.length - 1].generatedAt.getTime();
        logger.warn({ start: new Date(start).toISOString(), rows: rows.length, loadedFrom: rows[rows.length - 1].generatedAt.toISOString() }, "Signal history read hit its row cap - older setups in the window are missing");
      }
      cache.set(start, entry);
      // Keep only the newest few windows.
      for (const key of [...cache.keys()].sort((a, b) => cache.get(a)!.at - cache.get(b)!.at).slice(0, Math.max(0, cache.size - MAX_ENTRIES))) cache.delete(key);
      return entry;
    })
    .finally(() => loading.delete(start));
  loading.set(start, promise);
  return promise;
}

export async function getSignalHistory(query: SignalHistoryQuery, now = Date.now()): Promise<SignalHistory> {
  // A date range reads from its first day; otherwise the last `days`.
  const since = query.from ? istDayStart(query.from) : now - query.days * 86_400_000;
  // The Past tab (a page of ended setups, no outcome filter) is served by the database whenever the window has only
  // lifecycle rows - no window loaded into memory at all.
  if (query.page !== undefined && query.state === "ENDED" && !query.outcome && since >= LIFECYCLE_SINCE) return cachedPastPage(query, since, now);
  // The freshest cached window that covers this one.
  let entry: CacheEntry | undefined;
  for (const candidate of cache.values()) {
    if (candidate.start <= since && now - candidate.at < STALE_MS && (!entry || candidate.at > entry.at)) entry = candidate;
  }
  if (!entry) entry = await load(Math.min(since, now - MIN_WINDOW_MS), now);
  else if (now - entry.at >= FRESH_MS && !entry.refreshing) {
    // Serve what we have now; refresh the same window in the background (errors just keep the old one a while).
    const stale = entry;
    stale.refreshing = load(stale.start, now).catch(() => stale).finally(() => (stale.refreshing = undefined));
  }
  return querySignalHistory(entry.prepared, query, now, since);
}

/** Test hook. */
export function resetSignalHistoryCache(): void {
  cache.clear();
  loading.clear();
  pastCache.clear();
}
