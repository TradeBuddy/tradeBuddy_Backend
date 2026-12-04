import type { Instrument, MarketSnapshot } from "@prisma/client";
import { logger } from "../utils/logger.js";
import { NotFoundError } from "../utils/errors.js";
import { toLots } from "../utils/quantity.js";
import { env } from "../config/env.js";
import { istDateKey, isIndianMarketOpen, isSameIstDay } from "../utils/marketHours.js";
import * as upstoxService from "../integrations/upstox/upstox.service.js";
import type { ChangeInOiSource, MarketSnapshotDto, MarketTick } from "../models/market.model.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import * as marketSnapshotRepository from "../repositories/marketSnapshot.repository.js";
import * as upstoxMarketFeed from "../integrations/upstox/upstox.websocket.js";

/** change/% change vs. the previous trading day's close - null when there's no previous close to compare against. */
export function computeChange(ltp: number, prevClose: number | null): { change: number | null; changePercent: number | null } {
  if (!prevClose) {
    return { change: null, changePercent: null };
  }

  const change = ltp - prevClose;
  return { change, changePercent: (change / prevClose) * 100 };
}

/**
 * Whether a held tick may be presented as live: the feed must be connected
 * and the tick's own feed timestamp no older than `maxAgeMs`. A tick held
 * from before a disconnect keeps its last price, so it's always stale.
 */
export function isTickStale(tick: Pick<MarketTick, "capturedAt">, maxAgeMs: number, now = Date.now()): boolean {
  return !feedConnected || now - tick.capturedAt.getTime() > maxAgeMs;
}

function tickToDto(symbol: string, tick: MarketTick, source: "LIVE" | "SNAPSHOT", maxAgeMs: number): MarketSnapshotDto {
  const prevClose = tick.prevClose ?? null;

  return {
    instrumentKey: tick.instrumentKey,
    symbol,
    ltp: tick.ltp,
    bid: tick.bid,
    ask: tick.ask,
    bidQty: tick.bidQty,
    askQty: tick.askQty,
    volume: tick.volume,
    oi: tick.oi,
    changeInOi: tick.changeInOi,
    iv: tick.iv,
    delta: tick.delta,
    gamma: tick.gamma,
    theta: tick.theta,
    vega: tick.vega,
    rho: tick.rho,
    underlyingPrice: tick.underlyingPrice,
    dayOpen: tick.dayOpen ?? null,
    dayHigh: tick.dayHigh ?? null,
    dayLow: tick.dayLow ?? null,
    dayClose: tick.dayClose ?? null,
    prevClose,
    ...computeChange(tick.ltp, prevClose),
    timestamp: tick.capturedAt.toISOString(),
    quoteTimestamp: (tick.quoteAsOf ?? tick.capturedAt).toISOString(),
    oiTimestamp: tick.oi !== null ? (tick.oiAsOf ?? tick.capturedAt).toISOString() : undefined,
    changeInOiSource: tick.changeInOiSource,
    source,
    stale: source === "SNAPSHOT" || isTickStale(tick, maxAgeMs),
  };
}

/** Freshness bar per instrument type - options print less often than the underlying. */
function maxAgeFor(instrument: Instrument): number {
  return instrument.instrumentType === "OPTION" ? env.market.optionMaxAgeMs : env.market.underlyingMaxAgeMs;
}

function dbSnapshotToTick(instrumentKey: string, snapshot: MarketSnapshot): MarketTick {
  return {
    instrumentKey,
    ltp: Number(snapshot.ltp),
    bid: snapshot.bid ? Number(snapshot.bid) : null,
    ask: snapshot.ask ? Number(snapshot.ask) : null,
    bidQty: snapshot.bidQty,
    askQty: snapshot.askQty,
    volume: snapshot.volume !== null ? Number(snapshot.volume) : null,
    oi: snapshot.oi !== null ? Number(snapshot.oi) : null,
    // A persisted change's baseline isn't known here - don't present it as current.
    changeInOi: null,
    changeInOiSource: "UNKNOWN",
    iv: snapshot.iv ? Number(snapshot.iv) : null,
    delta: snapshot.delta ? Number(snapshot.delta) : null,
    gamma: snapshot.gamma ? Number(snapshot.gamma) : null,
    theta: snapshot.theta ? Number(snapshot.theta) : null,
    vega: snapshot.vega ? Number(snapshot.vega) : null,
    rho: snapshot.rho ? Number(snapshot.rho) : null,
    underlyingPrice: snapshot.underlyingPrice ? Number(snapshot.underlyingPrice) : null,
    capturedAt: snapshot.capturedAt,
  };
}

/**
 * Upstox's protobuf feed always sends OI/IV/Greeks as zero-valued defaults
 * for instrument types they don't apply to (proto3 scalars can't represent
 * "not applicable"), which would otherwise render as misleading 0s instead
 * of blanks. OI/change-in-OI are meaningful for FUTURE and OPTION; IV and
 * the Greeks only for OPTION; bid/ask/volume only for anything actually
 * traded (not INDEX).
 */
function maskFieldsByInstrumentType(tick: MarketTick, instrument: Instrument): MarketTick {
  const isOption = instrument.instrumentType === "OPTION";
  const isDerivative = instrument.instrumentType === "OPTION" || instrument.instrumentType === "FUTURE";
  const isTraded = instrument.instrumentType !== "INDEX";

  return {
    ...tick,
    bid: isTraded ? tick.bid : null,
    ask: isTraded ? tick.ask : null,
    bidQty: isTraded ? tick.bidQty : null,
    askQty: isTraded ? tick.askQty : null,
    volume: isTraded ? tick.volume : null,
    // Raw feed OI is in quantity (shares); convert to lots to match Groww/
    // Zerodha/every retail platform's display convention.
    oi: isDerivative ? toLots(tick.oi, instrument.lotSize) : null,
    changeInOi: isDerivative ? toLots(tick.changeInOi, instrument.lotSize) : null,
    iv: isOption ? tick.iv : null,
    delta: isOption ? tick.delta : null,
    gamma: isOption ? tick.gamma : null,
    theta: isOption ? tick.theta : null,
    vega: isOption ? tick.vega : null,
    rho: isOption ? tick.rho : null,
  };
}

/**
 * Owns the in-memory "current state" of the market: the latest tick per
 * instrument. Ticks arrive from the Upstox websocket feed (or REST polling
 * as a fallback) and are held in memory; `persistCurrentSnapshots` flushes a
 * periodic snapshot to PostgreSQL rather than writing every tick.
 */
const currentState = new Map<string, MarketTick>();
const subscribedInstrumentKeys = new Set<string>();
let liveFeedStarted = false;

/**
 * Called when the shared feed's token turns out to be dead (see the
 * "auth-expired" listener in server.ts), so the next `ensureLiveFeedStarted`
 * call - triggered by a fresh OAuth login - re-runs full initialization
 * instead of being skipped as an already-started no-op.
 */
export function markLiveFeedStopped(): void {
  liveFeedStarted = false;
}

/**
 * Shuts the shared Upstox feed down on purpose - used when the last connected
 * broker account disconnects, so nothing keeps streaming on a token nobody is
 * using any more. A later `ensureLiveFeedStarted` (fresh login or webhook
 * token) restarts it; the subscription list is kept for that.
 */
export function stopLiveFeed(): void {
  upstoxMarketFeed.close();
  liveFeedStarted = false;
}

/**
 * Change in OI (audit OI-1/OI-3). The feed has no change-in-OI field, so it
 * is derived against a baseline, in order of preference:
 *   PREV_CLOSE   - the previous session's last recorded OI (exchange convention),
 *   BROKER       - the broker's own net change (REST quotes carry it),
 *   SESSION_OPEN - the first OI seen, only if seen within the opening minutes.
 * Until one exists the change is UNKNOWN (null) - never a silent 0 from
 * whatever OI happened to be live when this process started. Baselines are
 * keyed by IST session and fetched in small batches by index probe, not by
 * scanning the day's snapshots.
 */
interface OiBaseline {
  session: string;
  oi: number;
  source: Exclude<ChangeInOiSource, "UNKNOWN">;
}

const OPENING_BASELINE_WINDOW_MINUTES = 5;
const BASELINE_RETRY_MS = 5 * 60_000;
const oiBaselines = new Map<string, OiBaseline>();
const openingCandidates = new Map<string, { session: string; oi: number }>();
const baselineLookupAt = new Map<string, number>();
const pendingBaselineKeys = new Set<string>();
let baselineFlushTimer: NodeJS.Timeout | null = null;

function sessionStart(session: string): Date {
  return new Date(`${session}T09:15:00+05:30`);
}

function minutesIntoSession(at: Date): number {
  return (at.getTime() - sessionStart(istDateKey(at)).getTime()) / 60_000;
}

function requestBaseline(instrumentKey: string, now = Date.now()): void {
  const last = baselineLookupAt.get(instrumentKey);
  if (last !== undefined && now - last < BASELINE_RETRY_MS) return;
  baselineLookupAt.set(instrumentKey, now);
  pendingBaselineKeys.add(instrumentKey);
  baselineFlushTimer ??= setTimeout(() => {
    baselineFlushTimer = null;
    void flushOiBaselines();
  }, 250);
}

/** Resolves every pending baseline in one batched query. Exported so tests (and startup) can await it. */
export async function flushOiBaselines(now = new Date()): Promise<void> {
  const keys = [...pendingBaselineKeys];
  pendingBaselineKeys.clear();
  if (keys.length === 0) return;

  const session = istDateKey(now);
  let rows: marketSnapshotRepository.OiBaselineRow[] = [];
  try {
    rows = await marketSnapshotRepository.findOiBaselines(keys, sessionStart(session));
  } catch (error) {
    logger.warn({ error, count: keys.length }, "OI baseline lookup failed - change in OI stays UNKNOWN for now");
  }

  const byKey = new Map(rows.map((row) => [row.instrumentKey, row]));
  for (const key of keys) {
    if (oiBaselines.get(key)?.session === session) continue; // resolved meanwhile (e.g. by a broker quote)
    const row = byKey.get(key);
    if (row?.prevOi) {
      oiBaselines.set(key, { session, oi: Number(row.prevOi), source: "PREV_CLOSE" });
    } else if (row?.firstOi && row.firstAt && minutesIntoSession(row.firstAt) <= OPENING_BASELINE_WINDOW_MINUTES) {
      oiBaselines.set(key, { session, oi: Number(row.firstOi), source: "SESSION_OPEN" });
    } else if (openingCandidates.get(key)?.session === session) {
      oiBaselines.set(key, { session, oi: (openingCandidates.get(key) as { oi: number }).oi, source: "SESSION_OPEN" });
    }
  }
}

/** Kept for startup compatibility - baselines are now resolved lazily per instrument. */
export async function loadSessionOpenOiBaseline(): Promise<void> {
  oiBaselines.clear();
  openingCandidates.clear();
  baselineLookupAt.clear();
}

function computeChangeInOi(
  instrumentKey: string,
  currentOi: number | null,
  capturedAt: Date,
  brokerChange: number | null
): { value: number | null; source: ChangeInOiSource } {
  if (currentOi === null) return { value: null, source: "UNKNOWN" };

  const session = istDateKey(capturedAt);
  const baseline = oiBaselines.get(instrumentKey);
  if (baseline && baseline.session === session) {
    return { value: currentOi - baseline.oi, source: baseline.source };
  }

  if (brokerChange !== null && Number.isFinite(brokerChange)) {
    oiBaselines.set(instrumentKey, { session, oi: currentOi - brokerChange, source: "BROKER" });
    return { value: brokerChange, source: "BROKER" };
  }

  const into = minutesIntoSession(capturedAt);
  if (into >= 0 && into <= OPENING_BASELINE_WINDOW_MINUTES && openingCandidates.get(instrumentKey)?.session !== session) {
    openingCandidates.set(instrumentKey, { session, oi: currentOi });
  }
  requestBaseline(instrumentKey);
  return { value: null, source: "UNKNOWN" };
}

/**
 * Subscribes the live feed to additional instrument keys (e.g. a specific
 * option chain's legs, requested on demand), skipping any already
 * subscribed so repeated calls for the same instruments are cheap no-ops.
 */
export function ensureSubscribed(instrumentKeys: string[], options: { pinned?: boolean } = {}): void {
  const now = Date.now();
  for (const key of instrumentKeys) {
    lastRequestedAt.set(key, now);
    if (options.pinned) pinnedKeys.add(key);
  }
  const newKeys = instrumentKeys.filter((key) => !subscribedInstrumentKeys.has(key));

  if (newKeys.length === 0) {
    return;
  }

  for (const key of newKeys) {
    subscribedInstrumentKeys.add(key);
  }

  upstoxMarketFeed.subscribe(newKeys);
  enforceSubscriptionCap();
}

/**
 * Upstox caps how many instruments one user may stream in full mode. Every
 * chain the radar evaluates adds option keys, so without a cap the list only
 * ever grows through the morning until Upstox stops delivering. Underlyings,
 * India VIX and futures are pinned; option keys are evicted least-recently
 * requested first (anything still in use is re-requested every scan).
 */
const pinnedKeys = new Set<string>();
/**
 * Legs of open positions - never evicted while the position is open. Eviction is least-recently-requested, and a
 * radar scan requests hundreds of chain contracts; when a slow monitor pass hadn't re-requested a position's legs in
 * time they were the "oldest" and got dropped, so the position read "live prices are stale or incomplete" until the
 * next pass re-added them - again and again through the day.
 */
let heldKeys = new Set<string>();
const lastRequestedAt = new Map<string, number>();

/**
 * Keeps these open positions' legs streamed. `replace` (a full monitor pass over every open position): exactly this
 * set is held, so closed positions' legs become evictable again. Otherwise (a newly locked trade) they're added.
 */
export function holdSubscribed(instrumentKeys: string[], { replace = false }: { replace?: boolean } = {}): void {
  const keys = instrumentKeys.filter(Boolean);
  heldKeys = replace ? new Set(keys) : new Set([...heldKeys, ...keys]);
  ensureSubscribed(keys);
}

function enforceSubscriptionCap(): void {
  const cap = env.market.maxFeedSubscriptions;
  const excess = subscribedInstrumentKeys.size - cap;
  if (excess <= 0) return;
  const evictable = [...subscribedInstrumentKeys]
    .filter((key) => !pinnedKeys.has(key) && !heldKeys.has(key))
    .sort((a, b) => (lastRequestedAt.get(a) ?? 0) - (lastRequestedAt.get(b) ?? 0))
    .slice(0, excess);
  if (evictable.length === 0) return;
  for (const key of evictable) {
    subscribedInstrumentKeys.delete(key);
    lastRequestedAt.delete(key);
  }
  upstoxMarketFeed.unsubscribe(evictable);
  logger.info({ evicted: evictable.length, subscribed: subscribedInstrumentKeys.size, cap }, "Feed subscription cap reached - evicted least-recently-used option contracts");
}

export function getSubscriptionStats(): { subscribed: number; pinned: number; held: number; cap: number } {
  return { subscribed: subscribedInstrumentKeys.size, pinned: pinnedKeys.size, held: heldKeys.size, cap: env.market.maxFeedSubscriptions };
}

/**
 * Starts the shared Upstox live feed the first time any user's broker
 * connects, subscribed to the tracked indices + equities. The feed and the
 * in-memory current state above are both app-wide singletons (not
 * per-user), so once started, every caller - including users with no
 * broker connection of their own - reads live data from the same state via
 * `getMarketData`/`getCurrentTick`. Option legs are NOT subscribed here -
 * there are too many (thousands per underlying across strikes/expiries) to
 * subscribe upfront, so `optionChainService` subscribes them on demand via
 * `ensureSubscribed` when a specific underlying+expiry is actually requested.
 */
export async function ensureLiveFeedStarted(accessToken: string): Promise<void> {
  try {
    // Always (re)point the feed at the latest token - a fresh OAuth login
    // (e.g. re-authenticating after the previous token expired) must reach
    // the feed even if a connection was already "started" once, otherwise
    // the feed is stuck retrying with the stale token forever while
    // `liveFeedStarted` silently blocks every later call from doing anything.
    await upstoxMarketFeed.connect(accessToken);

    if (liveFeedStarted) {
      return;
    }

    await loadSessionOpenOiBaseline();

    const trackedInstruments = await instrumentRepository.findTrackedUnderlyings();
    const instrumentKeys = trackedInstruments.map((instrument) => instrument.instrumentKey);

    ensureSubscribed(instrumentKeys, { pinned: true });
    liveFeedStarted = true;

    logger.info({ count: instrumentKeys.length }, "Live market data feed started");
  } catch (error) {
    logger.error({ error }, "Failed to start live market data feed");
  }
}

/**
 * After an instrument sync: subscribe any newly tracked underlyings. The feed reads the tracked list once when it
 * starts, so on a fresh database (empty list at that moment) nothing would stream until a restart.
 */
export async function subscribeTrackedInstruments(): Promise<number> {
  if (!liveFeedStarted) return 0;
  const tracked = await instrumentRepository.findTrackedUnderlyings();
  ensureSubscribed(tracked.map((instrument) => instrument.instrumentKey), { pinned: true });
  return tracked.length;
}

/**
 * NSE order books genuinely flicker empty on one side for sub-second
 * stretches (an order gets matched/cancelled a moment before the next
 * quote arrives) - a single tick catching that instant reports a literal
 * 0. Real trading platforms don't blank the price to zero when that
 * happens; they hold the last known quote until a new one replaces it.
 * `bid`/`ask` of exactly 0 (not null - null means "not applicable", e.g.
 * an index) is treated as "no update this tick" rather than "now zero",
 * as long as we have a previously known non-zero value to fall back to.
 */
function mergeTick(previous: MarketTick | undefined, incoming: MarketTick): MarketTick {
  // A partial frame (e.g. an LTPC-only update) carries no OHLC, quote, OI or
  // Greeks. Keep the last known values - but only from the same IST session
  // (yesterday's never leak into today) - and keep each field's OWN as-of
  // time, so a carried quote or OI ages honestly instead of looking as fresh
  // as the price that arrived with it (audit OI-2, Part 43).
  const sameSession = previous !== undefined && isSameIstDay(previous.capturedAt, incoming.capturedAt);
  const prev = sameSession ? previous : undefined;
  const carry = <K extends "dayOpen" | "dayHigh" | "dayLow" | "dayClose" | "prevClose" | "vwap">(key: K) => incoming[key] ?? prev?.[key];

  const quoteIncoming = incoming.bid !== null || incoming.ask !== null;
  const keepPreviousBid = incoming.bid === 0 && Boolean(prev?.bid);
  const keepPreviousAsk = incoming.ask === 0 && Boolean(prev?.ask);
  const quote = quoteIncoming
    ? {
        bid: keepPreviousBid ? (prev as MarketTick).bid : incoming.bid,
        bidQty: keepPreviousBid ? (prev as MarketTick).bidQty : incoming.bidQty,
        ask: keepPreviousAsk ? (prev as MarketTick).ask : incoming.ask,
        askQty: keepPreviousAsk ? (prev as MarketTick).askQty : incoming.askQty,
        quoteAsOf: incoming.capturedAt,
      }
    : { bid: prev?.bid ?? null, bidQty: prev?.bidQty ?? null, ask: prev?.ask ?? null, askQty: prev?.askQty ?? null, quoteAsOf: prev?.quoteAsOf };

  const oi =
    incoming.oi !== null
      ? { oi: incoming.oi, oiAsOf: incoming.capturedAt, changeInOi: incoming.changeInOi, changeInOiSource: incoming.changeInOiSource }
      : { oi: prev?.oi ?? null, oiAsOf: prev?.oiAsOf, changeInOi: prev?.changeInOi ?? null, changeInOiSource: prev?.changeInOiSource ?? ("UNKNOWN" as const) };

  const greeksIncoming = [incoming.iv, incoming.delta, incoming.gamma, incoming.theta, incoming.vega].some((value) => value !== null);
  const greeks = greeksIncoming
    ? { iv: incoming.iv, delta: incoming.delta, gamma: incoming.gamma, theta: incoming.theta, vega: incoming.vega, rho: incoming.rho, greeksAsOf: incoming.capturedAt }
    : { iv: prev?.iv ?? null, delta: prev?.delta ?? null, gamma: prev?.gamma ?? null, theta: prev?.theta ?? null, vega: prev?.vega ?? null, rho: prev?.rho ?? null, greeksAsOf: prev?.greeksAsOf };

  return {
    ...incoming,
    ...quote,
    ...oi,
    ...greeks,
    volume: incoming.volume ?? prev?.volume ?? null,
    dayOpen: carry("dayOpen"),
    dayHigh: carry("dayHigh"),
    dayLow: carry("dayLow"),
    dayClose: carry("dayClose"),
    prevClose: carry("prevClose"),
    vwap: carry("vwap"),
  };
}

function isValidPrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** A finite, non-negative number, else null - for optional numeric fields where bad data should read as "unknown", not poison the tick. */
function sanitizeOptional(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function sanitizeSigned(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Why a tick can't be used at all, or null when it's acceptable. */
export function validateTick(tick: MarketTick, previous?: MarketTick): string | null {
  if (!isValidPrice(tick.ltp)) return "INVALID_PRICE";
  if (!(tick.capturedAt instanceof Date) || Number.isNaN(tick.capturedAt.getTime())) return "INVALID_TIMESTAMP";
  if (previous && tick.capturedAt.getTime() < previous.capturedAt.getTime()) return "OUT_OF_ORDER";
  // A crossed book (bid above ask) is a bad quote, not a price - quarantined so nothing is valued at it.
  if (typeof tick.bid === "number" && typeof tick.ask === "number" && tick.bid > 0 && tick.ask > 0 && tick.bid > tick.ask) return "CROSSED_QUOTE";
  return null;
}

function sanitizeTick(tick: MarketTick): MarketTick {
  return {
    ...tick,
    bid: sanitizeOptional(tick.bid),
    ask: sanitizeOptional(tick.ask),
    bidQty: sanitizeOptional(tick.bidQty),
    askQty: sanitizeOptional(tick.askQty),
    volume: sanitizeOptional(tick.volume),
    // A live contract with OI exactly 0 is the protobuf default for "field
    // not sent" (audit OI-1) - treat it as missing, never as a real reading.
    oi: typeof tick.oi === "number" && Number.isFinite(tick.oi) && tick.oi > 0 ? tick.oi : null,
    iv: tick.iv !== null && Number.isFinite(tick.iv) && tick.iv > 0 ? tick.iv : null,
    delta: sanitizeSigned(tick.delta),
    gamma: sanitizeSigned(tick.gamma),
    theta: sanitizeSigned(tick.theta),
    vega: sanitizeSigned(tick.vega),
    rho: sanitizeSigned(tick.rho),
    dayOpen: isValidPrice(tick.dayOpen) ? tick.dayOpen : undefined,
    dayHigh: isValidPrice(tick.dayHigh) ? tick.dayHigh : undefined,
    dayLow: isValidPrice(tick.dayLow) ? tick.dayLow : undefined,
    dayClose: isValidPrice(tick.dayClose) ? tick.dayClose : undefined,
    prevClose: isValidPrice(tick.prevClose) ? tick.prevClose : undefined,
    vwap: isValidPrice(tick.vwap) ? tick.vwap : undefined,
    totalBuyQty: sanitizeOptional(tick.totalBuyQty),
    totalSellQty: sanitizeOptional(tick.totalSellQty),
    depthBidQty: sanitizeOptional(tick.depthBidQty),
    depthAskQty: sanitizeOptional(tick.depthAskQty),
  };
}

type TickListener = (tick: MarketTick) => void;
const tickListeners = new Set<TickListener>();

/**
 * Every accepted, merged tick - the hook the OI state engine, intraday bars
 * and event triggers hang off, so they see exactly what the rest of the
 * system sees. Returns an unsubscribe function.
 */
export function onTick(listener: TickListener): () => void {
  tickListeners.add(listener);
  return () => tickListeners.delete(listener);
}

const rejectedTickCounts = new Map<string, number>();
let acceptedTickCount = 0;

/** Running totals - safe mode diffs these between scans for a rejected-tick rate. */
/**
 * How far behind the exchange the process is: receive time minus the feed's own timestamp, per batch. A steady lag
 * near UNDERLYING_MAX_AGE_MS (2 Nov: ~13s on every symbol, NIFTY included, with clocks in sync) means the process
 * can't keep up with the feed, so every price reads stale and safe mode blocks buying.
 */
const feedLagSamples: Array<{ at: number; lagMs: number }> = [];
const FEED_LAG_WINDOW_MS = 60_000;

function recordFeedLag(ticks: MarketTick[], receivedAt: number): void {
  let newest = 0;
  for (const tick of ticks) newest = Math.max(newest, tick.capturedAt.getTime());
  if (!newest) return;
  feedLagSamples.push({ at: receivedAt, lagMs: receivedAt - newest });
  while (feedLagSamples.length && (feedLagSamples.length > 5000 || receivedAt - feedLagSamples[0].at > FEED_LAG_WINDOW_MS)) feedLagSamples.shift();
}

/** Feed lag over the last minute (ms): median, 90th percentile, max. Null without samples. */
export function getFeedLag(now = Date.now()): { samples: number; p50Ms: number; p90Ms: number; maxMs: number } | null {
  const recent = feedLagSamples.filter((sample) => now - sample.at <= FEED_LAG_WINDOW_MS).map((sample) => sample.lagMs).sort((a, b) => a - b);
  if (!recent.length) return null;
  const at = (q: number) => Math.round(recent[Math.min(recent.length - 1, Math.floor(q * recent.length))]);
  return { samples: recent.length, p50Ms: at(0.5), p90Ms: at(0.9), maxMs: Math.round(recent[recent.length - 1]) };
}

export function getTickCounters(): { accepted: number; rejected: number } {
  let rejected = 0;
  for (const [reason, count] of rejectedTickCounts) if (reason !== "NO_LAST_PRICE") rejected += count;
  return { accepted: acceptedTickCount, rejected };
}

/** Counts of ticks refused by validateTick since start, by reason - surfaced for monitoring. */
export function getRejectedTickCounts(): Record<string, number> {
  return Object.fromEntries(rejectedTickCounts);
}

/**
 * Returns the merged ticks (computed changeInOi, sticky bid/ask applied) -
 * callers that broadcast/forward ticks (server.ts) must use this return
 * value, not the raw input, or downstream consumers see the same
 * unprocessed data this function exists to fix. Invalid prices (0, negative,
 * NaN, Infinity) and ticks older than the one already held are dropped, not
 * stored.
 */
export function updateTicks(ticks: MarketTick[]): MarketTick[] {
  const merged: MarketTick[] = [];
  const receivedAt = new Date();
  recordFeedLag(ticks, receivedAt.getTime());

  for (const incoming of ticks) {
    const previous = currentState.get(incoming.instrumentKey);
    let tick = incoming;
    let rejection = validateTick(tick, previous);
    // A frame without a last-traded price (the feed's 0 default when ltpc isn't sent - e.g. a quote-only update)
    // for an instrument already priced this session: the last price hasn't changed. Keep it and take the fresh
    // quote, instead of dropping the update as "invalid".
    if (rejection === "INVALID_PRICE" && tick.ltp === 0 && previous && isValidPrice(previous.ltp) && isSameIstDay(previous.capturedAt, tick.capturedAt)) {
      tick = { ...tick, ltp: previous.ltp };
      rejection = validateTick(tick, previous);
    }
    if (rejection) {
      // No last price at all (a strike that hasn't traded yet) is missing data, not bad data - it is not stored,
      // but it doesn't count toward the invalid-tick rate safe mode watches.
      const reason = rejection === "INVALID_PRICE" && tick.ltp === 0 ? "NO_LAST_PRICE" : rejection;
      rejectedTickCounts.set(reason, (rejectedTickCounts.get(reason) ?? 0) + 1);
      continue;
    }

    const clean = sanitizeTick(tick);
    const change = computeChangeInOi(clean.instrumentKey, clean.oi, clean.capturedAt, clean.oi !== null ? tick.changeInOi : null);
    const mergedTick = mergeTick(previous, { ...clean, changeInOi: change.value, changeInOiSource: change.source, receivedAt });
    currentState.set(tick.instrumentKey, mergedTick);
    merged.push(mergedTick);
    acceptedTickCount++;
    for (const listener of tickListeners) {
      try {
        listener(mergedTick);
      } catch (error) {
        logger.warn({ error }, "Tick listener failed");
      }
    }
    if (mergedTick.capturedAt.getTime() > lastAnyTickAt) lastAnyTickAt = mergedTick.capturedAt.getTime();
  }

  return merged;
}

/** Feed timestamp of the freshest tick for ANY instrument - lets a single silent instrument be told apart from a silent feed. */
let lastAnyTickAt = 0;

const circuitLimits = new Map<string, { upper: number; lower: number; date: string }>();

export function setCircuitLimits(instrumentKey: string, upper: number, lower: number, now = new Date()): void {
  if (isValidPrice(upper) && isValidPrice(lower) && upper > lower) {
    circuitLimits.set(instrumentKey, { upper, lower, date: istDateKey(now) });
  }
}

/**
 * Refreshes today's exchange price bands for the tracked (non-index)
 * underlyings from the REST quote - the stream doesn't carry them.
 */
export async function refreshCircuitLimits(accessToken: string): Promise<number> {
  const instruments = (await instrumentRepository.findTrackedUnderlyings()).filter((instrument) => instrument.instrumentType !== "INDEX");
  if (instruments.length === 0) return 0;

  const quotes = await upstoxService.fetchQuotes(instruments.map((instrument) => instrument.instrumentKey), accessToken);
  let updated = 0;
  for (const quote of quotes) {
    if (quote.upperCircuit && quote.lowerCircuit) {
      setCircuitLimits(quote.instrumentKey, quote.upperCircuit, quote.lowerCircuit);
      updated++;
    }
  }
  return updated;
}

export type TradingStatus = "TRADING" | "HALTED" | "UPPER_CIRCUIT" | "LOWER_CIRCUIT" | "UNKNOWN";

/**
 * Whether this instrument can actually be traded right now (Parts 56-57):
 * - at/next to its exchange price band -> UPPER/LOWER_CIRCUIT;
 * - silent for longer than haltAfterMs while the feed is connected and other
 *   instruments are still printing -> HALTED (the market is open, this name isn't).
 */
export function getTradingStatus(instrumentKey: string, now = Date.now()): TradingStatus {
  const tick = currentState.get(instrumentKey);
  if (!tick) return "UNKNOWN";

  const band = circuitLimits.get(instrumentKey);
  if (band && band.date === istDateKey(new Date(now))) {
    if (tick.ltp >= band.upper * 0.998) return "UPPER_CIRCUIT";
    if (tick.ltp <= band.lower * 1.002) return "LOWER_CIRCUIT";
  }

  const age = now - tick.capturedAt.getTime();
  const feedAlive = feedConnected && now - lastAnyTickAt < 5_000;
  if (feedAlive && age > env.market.haltAfterMs) return "HALTED";
  return "TRADING";
}

export function getCurrentTick(instrumentKey: string): MarketTick | undefined {
  return currentState.get(instrumentKey);
}

/** Age of the held tick's data (now - capturedAt), or null when there's no tick. */
export function getTickAgeMs(instrumentKey: string, now = Date.now()): number | null {
  const tick = currentState.get(instrumentKey);
  return tick ? now - tick.capturedAt.getTime() : null;
}

let feedConnected = false;
let feedStateChangedAt = new Date();

/** Wired to the Upstox feed's connected/disconnected events in server.ts. */
const disconnectTimes: number[] = [];

export function setFeedConnected(connected: boolean): void {
  if (feedConnected !== connected) {
    feedConnected = connected;
    feedStateChangedAt = new Date();
    if (!connected) {
      disconnectTimes.push(Date.now());
      if (disconnectTimes.length > 50) disconnectTimes.shift();
    }
    logger.warn({ connected }, "Live market feed state changed");
  }
}

/** Disconnects within the trailing window - a flapping feed is a safe-mode trigger. */
export function getRecentDisconnectCount(windowMs: number, now = Date.now()): number {
  return disconnectTimes.filter((time) => now - time <= windowMs).length;
}

export function getFeedStatus(): { connected: boolean; since: Date } {
  return { connected: feedConnected, since: feedStateChangedAt };
}

export interface MarketBreadthDto {
  /** Tracked equities with a fresh live price and a previous close. */
  sample: number;
  advances: number;
  declines: number;
  unchanged: number;
  /** advances / (advances + declines); null below MIN_BREADTH_SAMPLE. */
  advanceRatio: number | null;
  /** Breadth of the tracked stock universe (the feed's subscriptions), not every NSE listing. */
  universe: "TRACKED_EQUITIES";
}

const MIN_BREADTH_SAMPLE = 10;

/**
 * Radar spec §1 market breadth - advance/decline across tracked equities
 * from the live feed. Only fresh ticks count, so a stale feed yields no
 * breadth (null ratio), never a stale one.
 */
export function getMarketBreadth(now = Date.now()): MarketBreadthDto {
  let advances = 0;
  let declines = 0;
  let unchanged = 0;
  for (const tick of currentState.values()) {
    if (!tick.instrumentKey.startsWith("NSE_EQ|") || !tick.prevClose || isTickStale(tick, env.market.underlyingMaxAgeMs, now)) continue;
    const change = (tick.ltp - tick.prevClose) / tick.prevClose;
    if (change > 0.0005) advances++;
    else if (change < -0.0005) declines++;
    else unchanged++;
  }
  const sample = advances + declines + unchanged;
  const moving = advances + declines;
  return {
    sample,
    advances,
    declines,
    unchanged,
    advanceRatio: sample >= MIN_BREADTH_SAMPLE && moving > 0 ? Math.round((advances / moving) * 1000) / 1000 : null,
    universe: "TRACKED_EQUITIES",
  };
}

/** A directional index view that breadth contradicts: rising index on narrow breadth, or the mirror. */
export function breadthConflict(lean: string, breadth: Pick<MarketBreadthDto, "advanceRatio" | "advances" | "declines">): string | null {
  if (breadth.advanceRatio === null) return null;
  const pct = Math.round(breadth.advanceRatio * 100);
  if (lean === "UP" && breadth.advanceRatio < 0.35) return `Breadth disagrees: only ${pct}% of tracked stocks are up (${breadth.advances}/${breadth.advances + breadth.declines})`;
  if (lean === "DOWN" && breadth.advanceRatio > 0.65) return `Breadth disagrees: ${pct}% of tracked stocks are up (${breadth.advances}/${breadth.advances + breadth.declines})`;
  return null;
}

export interface FeedHealthSnapshot {
  connected: boolean;
  since: string;
  /** How long since any instrument printed (null = nothing received yet). */
  lastTickAgoMs: number | null;
  marketOpen: boolean;
  /** Market is open but prices aren't flowing - held prices must not be shown as live. */
  stale: boolean;
}

/** What the frontend needs to decide whether its on-screen prices are live (pushed as "feed-status"). */
export function getFeedHealthSnapshot(now = Date.now()): FeedHealthSnapshot {
  const lastTickAgoMs = lastAnyTickAt > 0 ? now - lastAnyTickAt : null;
  const marketOpen = isIndianMarketOpen(new Date(now));
  return {
    connected: feedConnected,
    since: feedStateChangedAt.toISOString(),
    lastTickAgoMs,
    marketOpen,
    stale: marketOpen && (!feedConnected || lastTickAgoMs === null || lastTickAgoMs > env.market.underlyingMaxAgeMs),
  };
}

export function getAllCurrentTicks(): MarketTick[] {
  return [...currentState.values()];
}

export async function getMarketData(symbol: string): Promise<MarketSnapshotDto> {
  try {
    const instrument = await instrumentRepository.findBySymbol(symbol);

    if (!instrument) {
      throw new NotFoundError(`Instrument '${symbol}' not found`);
    }

    const liveTick = currentState.get(instrument.instrumentKey);

    if (liveTick) {
      return tickToDto(symbol, maskFieldsByInstrumentType(liveTick, instrument), "LIVE", maxAgeFor(instrument));
    }

    const latestSnapshot = await marketSnapshotRepository.findLatestByInstrumentId(instrument.id);

    if (!latestSnapshot) {
      throw new NotFoundError(`No market data available yet for '${symbol}'`);
    }

    const tick = dbSnapshotToTick(instrument.instrumentKey, latestSnapshot);
    return tickToDto(symbol, maskFieldsByInstrumentType(tick, instrument), "SNAPSHOT", maxAgeFor(instrument));
  } catch (error) {
    logger.error({ error, symbol }, "Failed to fetch market data");
    throw error;
  }
}

/**
 * Returns live/latest data for every tracked underlying (indices + tracked
 * equities - the exact set the live feed is subscribed to) in one call, so
 * a dashboard can render its whole watchlist without one REST request per
 * symbol.
 */
export async function getAllTrackedMarketData(): Promise<MarketSnapshotDto[]> {
  try {
    const instruments = await instrumentRepository.findTrackedUnderlyings();

    const missingIds = instruments
      .filter((instrument) => !currentState.has(instrument.instrumentKey))
      .map((instrument) => instrument.id);

    const dbSnapshots = await marketSnapshotRepository.findLatestByInstrumentIds(missingIds);

    const results: MarketSnapshotDto[] = [];

    for (const instrument of instruments) {
      const resolved = resolveTickForInstrument(instrument, dbSnapshots);

      if (resolved) {
        results.push(tickToDto(instrument.symbol, maskFieldsByInstrumentType(resolved.tick, instrument), resolved.source, maxAgeFor(instrument)));
      }
    }

    return results;
  } catch (error) {
    logger.error({ error }, "Failed to fetch all tracked market data");
    throw error;
  }
}

/**
 * Index-only counterpart to `getAllTrackedMarketData`, for the dashboard's
 * ticker strip: same live/DB-fallback resolution, but queries just the core
 * indices instead of indices + every tracked equity, so the dashboard never
 * pays to fetch (or return) stock rows it doesn't show.
 */
export async function getDashboardMarketData(): Promise<MarketSnapshotDto[]> {
  try {
    const instruments = await instrumentRepository.findTrackedIndices();

    const missingIds = instruments
      .filter((instrument) => !currentState.has(instrument.instrumentKey))
      .map((instrument) => instrument.id);

    const dbSnapshots = await marketSnapshotRepository.findLatestByInstrumentIds(missingIds);

    const results: MarketSnapshotDto[] = [];

    for (const instrument of instruments) {
      const resolved = resolveTickForInstrument(instrument, dbSnapshots);

      if (resolved) {
        results.push(tickToDto(instrument.symbol, maskFieldsByInstrumentType(resolved.tick, instrument), resolved.source, maxAgeFor(instrument)));
      }
    }

    return results;
  } catch (error) {
    logger.error({ error }, "Failed to fetch dashboard market data");
    throw error;
  }
}

function resolveTickForInstrument(
  instrument: Instrument,
  dbSnapshots: Map<string, MarketSnapshot>
): { tick: MarketTick; source: "LIVE" | "SNAPSHOT" } | null {
  const liveTick = currentState.get(instrument.instrumentKey);

  if (liveTick) {
    return { tick: liveTick, source: "LIVE" };
  }

  const snapshot = dbSnapshots.get(instrument.id);
  return snapshot ? { tick: dbSnapshotToTick(instrument.instrumentKey, snapshot), source: "SNAPSHOT" } : null;
}

/** Feed timestamp of the last row persisted per instrument - a tick that hasn't moved since isn't written again. */
const lastPersistedAt = new Map<string, number>();

/** Test hook. */
export function resetPersistedSnapshotState(): void {
  lastPersistedAt.clear();
}

/**
 * Snapshot history (one row per instrument per persist interval, 1 minute by
 * default). Only real data is written:
 * - only while the NSE session is open - overnight and weekends the held ticks
 *   never change, and writing them every 15s 24x7 was ~75% of a 38 GB table;
 * - only ticks that moved since their last persisted row (same feed timestamp
 *   = the same data);
 * - only today's ticks - a tick held over from an earlier session is already
 *   stored.
 */
export async function persistCurrentSnapshots(now = new Date()): Promise<void> {
  if (!isIndianMarketOpen(now)) {
    return;
  }

  const ticks = getAllCurrentTicks().filter(
    (tick) => isSameIstDay(tick.capturedAt, now) && lastPersistedAt.get(tick.instrumentKey) !== tick.capturedAt.getTime()
  );

  if (ticks.length === 0) {
    return;
  }

  try {
    const instruments = await instrumentRepository.findByInstrumentKeys(
      ticks.map((tick) => tick.instrumentKey)
    );

    const instrumentIdByKey = new Map(
      instruments.map((instrument) => [instrument.instrumentKey, instrument.id])
    );

    await marketSnapshotRepository.createMany(instrumentIdByKey, ticks);
    for (const tick of ticks) lastPersistedAt.set(tick.instrumentKey, tick.capturedAt.getTime());

    logger.debug({ count: ticks.length }, "Persisted market snapshots");
  } catch (error) {
    logger.error({ error }, "Failed to persist market snapshots");
  }
}
