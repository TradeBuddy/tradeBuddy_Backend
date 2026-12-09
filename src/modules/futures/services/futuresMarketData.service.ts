import { prisma } from "../../../config/database.js";
import path from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { env } from "../../../config/env.js";
import { logger } from "../../../utils/logger.js";
import { isIndianMarketOpen, istDateKey } from "../../../utils/marketHours.js";
import { getCurrentTick } from "../../../services/market.service.js";
import * as connectionRepository from "../../../repositories/connection.repository.js";
import * as upstoxClient from "../../../integrations/upstox/upstox.client.js";
import { isEnabled } from "../../../services/featureFlags.service.js";
import { getActive } from "../../../services/engineConfig.service.js";
import * as core from "../calculations/core.js";
import { classifyOI, readOIBuildup, thresholdsForStep, type OIObservation } from "../calculations/oiBuildup.js";
import { MARKET_DATA_CONFIG_KEY, marketDataConfig, type MarketDataConfig } from "../configurations/marketData.config.js";
import { expiryInstant, listContracts } from "./futuresContracts.service.js";
import type { ContractMonth, DepthLevel, FuturesContractDto, FuturesMarketDataDto, FuturesQuoteDto, FuturesSegment, FuturesUnderlyingDto } from "../types/marketData.types.js";

/**
 * Futures market data (spec §8-9), behind FUTURES_MARKET_DATA_ENABLED.
 *
 * Isolation from Options: futures quotes come from Upstox's REST quote endpoint on this module's own timer - the
 * shared WebSocket feed and its options subscriptions are never touched. Spot prices are READ from the shared feed's
 * in-memory state (getCurrentTick), never subscribed. Independent retries and circuit breaker.
 *
 * Nothing is invented: a value the quote doesn't carry is null, and basis is null (with the reason) when spot and
 * futures prices aren't from comparable moments.
 */

const MAX_KEYS_PER_REQUEST = 500;
/** Previous-day close/OI is saved per IST date so a restart doesn't refetch it (the historical API is rate limited). */
const prevDayDir = () => path.resolve(env.futuresStorageDir);
const prevDayFile = (day: string) => path.join(prevDayDir(), `prevday-${day}.json`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The parts of Upstox's full quote the module reads (more fields than the shared type declares). */
export interface RawFuturesQuote {
  instrument_token: string;
  last_price: number;
  net_change?: number;
  volume?: number;
  average_price?: number;
  oi?: number;
  oi_day_high?: number;
  oi_day_low?: number;
  ohlc?: { open?: number; high?: number; low?: number; close?: number };
  depth?: { buy?: Array<{ price: number; quantity: number; orders?: number }>; sell?: Array<{ price: number; quantity: number; orders?: number }> };
  total_buy_quantity?: number;
  total_sell_quantity?: number;
  lower_circuit_limit?: number;
  upper_circuit_limit?: number;
  timestamp?: string;
  last_trade_time?: string;
}

export interface SpotReading {
  price: number;
  time: number;
}

export interface PrevDay {
  close: number | null;
  oi: number | null;
}

const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const positive = (value: unknown): number | null => {
  const n = num(value);
  return n !== null && n > 0 ? n : null;
};
const levels = (rows: Array<{ price: number; quantity: number; orders?: number }> | undefined): DepthLevel[] =>
  (rows ?? []).filter((r) => positive(r.price) !== null).slice(0, 5).map((r) => ({ price: r.price, quantity: r.quantity, orders: num(r.orders) }));
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/**
 * Pure: one contract's snapshot from a raw quote plus spot, previous-day values and recent OI observations.
 * Every number comes from the quote or a §10 formula; missing inputs give nulls.
 */
export function buildQuoteSnapshot(input: {
  contract: FuturesContractDto;
  raw: RawFuturesQuote;
  receivedAt: number;
  spot: SpotReading | null;
  prevDay: PrevDay | null;
  observations: OIObservation[];
  config: MarketDataConfig;
  riskFreeRate: number;
  marketOpen: boolean;
  now: number;
}): FuturesQuoteDto {
  const { contract, raw, spot, prevDay, config, now } = input;
  const ltp = raw.last_price;
  const netChange = num(raw.net_change);
  const prevClose = netChange !== null ? ltp - netChange : prevDay?.close ?? null;
  const oi = num(raw.oi);
  const prevDayOi = prevDay?.oi ?? null;
  const buy = levels(raw.depth?.buy);
  const sell = levels(raw.depth?.sell);
  const bid = buy[0]?.price ?? null;
  const ask = sell[0]?.price ?? null;
  const quoteTime = raw.timestamp ? Date.parse(raw.timestamp) : null;
  const lastTradeTime = raw.last_trade_time && /^\d+$/.test(raw.last_trade_time) ? Number(raw.last_trade_time) : null;

  // Basis needs spot and futures prices from comparable moments.
  // - Market open with a two-sided book: the futures MID (the book is live even when an illiquid next-month contract
  //   last traded a minute ago), against a spot price that is recent relative to when the quote was received.
  // - Otherwise: the last trade, whose time must be within the tolerance of the spot price's.
  // - After the close both are final prices and are compared as they are.
  const tolerance = config.basisAlignmentToleranceSeconds * 1000;
  const mid = core.midPrice(bid, ask);
  const basisPriceSource: "MID" | "LTP" = input.marketOpen && mid !== null ? "MID" : "LTP";
  const futuresRef = basisPriceSource === "MID" ? mid : ltp;
  const dividendYieldAssumed = contract.segment === "STOCK" ? config.stockDividendYield : 0;
  let basisUnavailableReason: string | null = null;
  if (!spot) basisUnavailableReason = "No spot price from the live feed for this underlying";
  else if (input.marketOpen && basisPriceSource === "MID" && !core.timestampsAligned(input.receivedAt, spot.time, tolerance)) {
    basisUnavailableReason = `Spot price is ${Math.round(Math.abs(input.receivedAt - spot.time) / 1000)}s older than the futures quote`;
  } else if (input.marketOpen && basisPriceSource === "LTP" && lastTradeTime !== null && !core.timestampsAligned(lastTradeTime, spot.time, tolerance)) {
    basisUnavailableReason = `No two-sided book, and the last futures trade and spot price are ${Math.round(Math.abs(lastTradeTime - spot.time) / 1000)}s apart`;
  }
  const spotPrice = basisUnavailableReason === null && spot ? spot.price : null;
  const days = core.calendarDaysToExpiry(now, expiryInstant(contract.expiry));
  const fair = core.fairValue(spotPrice, input.riskFreeRate, dividendYieldAssumed, core.yearsToExpiry(now, expiryInstant(contract.expiry)));

  const intraday = readOIBuildup(input.observations, thresholdsForStep(Math.max(0.25, config.pollIntervalSeconds / 60)));
  const ageMs = Math.max(0, now - input.receivedAt);
  return {
    ...contract,
    calendarDaysToExpiry: days ?? contract.calendarDaysToExpiry,
    ltp,
    prevClose,
    change: core.priceChange(ltp, prevClose),
    changePct: core.priceChangePct(ltp, prevClose),
    open: positive(raw.ohlc?.open),
    high: positive(raw.ohlc?.high),
    low: positive(raw.ohlc?.low),
    vwap: positive(raw.average_price),
    volume: num(raw.volume),
    oi,
    prevDayOi,
    oiChange: core.oiChange(oi, prevDayOi),
    oiChangePct: core.oiChangePct(oi, prevDayOi),
    oiDayHigh: num(raw.oi_day_high),
    oiDayLow: num(raw.oi_day_low),
    bid,
    ask,
    bidQty: buy[0]?.quantity ?? null,
    askQty: sell[0]?.quantity ?? null,
    spreadPct: core.spreadPct(bid, ask),
    orderBookImbalance: core.orderBookImbalance(num(raw.total_buy_quantity), num(raw.total_sell_quantity)),
    depth: { buy, sell },
    upperCircuit: positive(raw.upper_circuit_limit),
    lowerCircuit: positive(raw.lower_circuit_limit),
    spot: spot?.price ?? null,
    basis: core.basis(futuresRef, spotPrice),
    basisPct: core.basisPct(futuresRef, spotPrice),
    annualisedBasisPct: core.annualisedBasisPct(futuresRef, spotPrice, days),
    basisPriceSource: spotPrice === null ? null : basisPriceSource,
    fairValue: fair,
    fairValueDeviationPct: core.fairValueDeviationPct(futuresRef, fair),
    dividendYieldAssumed,
    basisUnavailableReason,
    oiBuildup: classifyOI(core.priceChangePct(ltp, prevClose), core.oiChangePct(oi, prevDayOi)),
    intradayBuildup: { classification: intraday.classification, persistence: intraday.persistence, confirmed: intraday.confirmed },
    quoteTime: iso(quoteTime),
    lastTradeTime: iso(lastTradeTime),
    receivedAt: new Date(input.receivedAt).toISOString(),
    ageMs,
    fresh: ageMs <= config.pollIntervalSeconds * config.staleAfterPolls * 1000,
  };
}

/** Pure: groups contract snapshots by underlying with rollover % and calendar spread. */
export function groupByUnderlying(quotes: FuturesQuoteDto[], spotTimes: Map<string, number>): FuturesUnderlyingDto[] {
  const groups = new Map<string, FuturesQuoteDto[]>();
  for (const q of quotes) groups.set(q.underlying, [...(groups.get(q.underlying) ?? []), q]);
  return [...groups.entries()]
    .map(([underlying, contracts]) => {
      contracts.sort((a, b) => a.expiry.localeCompare(b.expiry));
      const current = contracts.find((c) => c.contractMonth === "CURRENT");
      const next = contracts.find((c) => c.contractMonth === "NEXT");
      const total = current?.oi != null && next?.oi != null ? current.oi + next.oi : null;
      const spotTime = spotTimes.get(underlying) ?? null;
      return {
        underlying,
        segment: contracts[0].segment as FuturesSegment,
        spot: contracts.find((c) => c.spot !== null)?.spot ?? null,
        spotTime: iso(spotTime),
        rolloverPct: core.rolloverPct(next?.oi ?? null, total),
        calendarSpread: core.calendarSpread(next?.ltp ?? null, current?.ltp ?? null),
        contracts,
      };
    })
    .sort((a, b) => (a.segment === b.segment ? a.underlying.localeCompare(b.underlying) : a.segment === "INDEX" ? -1 : 1));
}

// --- live state (module-local namespace) ---------------------------------------------------------------------------

interface Held {
  raw: RawFuturesQuote;
  receivedAt: number;
  observations: OIObservation[];
}

const state = {
  quotes: new Map<string, Held>(),
  prevDay: new Map<string, { day: string; value: PrevDay }>(),
  prevDayLoading: false,
  prevDayRetryAt: null as number | null,
  prevDayFailures: 0,
  prevDayRestoredFor: null as string | null,
  /** When this process's futures state started - the previous-day loader waits a grace period after it. */
  startedAt: Date.now(),
  lastPollAt: null as number | null,
  lastSuccessAt: null as number | null,
  lastError: null as string | null,
  consecutiveFailures: 0,
  pausedUntil: null as number | null,
  contractsTracked: 0,
  polling: false,
  /** After the close one more poll records the final prices; then polling idles until the next open. */
  closedSnapshotTaken: false,
};

export function resetState(): void {
  state.quotes.clear();
  state.prevDay.clear();
  Object.assign(state, { prevDayLoading: false, prevDayRetryAt: null, prevDayFailures: 0, prevDayRestoredFor: null, startedAt: Date.now(), lastPollAt: null, lastSuccessAt: null, lastError: null, consecutiveFailures: 0, pausedUntil: null, contractsTracked: 0, polling: false, closedSnapshotTaken: false });
}

async function config(): Promise<MarketDataConfig> {
  void marketDataConfig; // keep the registration import
  return (await getActive<MarketDataConfig>(MARKET_DATA_CONFIG_KEY)).payload;
}

/** Loads today's saved previous-day values (once per IST date). Missing or unreadable file = nothing loaded. */
async function restorePrevDay(today: string): Promise<void> {
  if (state.prevDayRestoredFor === today) return;
  state.prevDayRestoredFor = today;
  try {
    const saved = JSON.parse(await readFile(prevDayFile(today), "utf8")) as Record<string, PrevDay>;
    for (const [key, value] of Object.entries(saved)) {
      if (!state.prevDay.has(key)) state.prevDay.set(key, { day: today, value: { close: num(value.close), oi: num(value.oi) } });
    }
  } catch {
    // no file yet for today
  }
}

async function savePrevDay(today: string): Promise<void> {
  const out: Record<string, PrevDay> = {};
  for (const [key, entry] of state.prevDay) if (entry.day === today) out[key] = entry.value;
  try {
    await mkdir(prevDayDir(), { recursive: true });
    await writeFile(prevDayFile(today), JSON.stringify(out));
  } catch (error) {
    logger.warn({ error }, "Futures previous-day data not saved");
  }
}

/**
 * Previous session's close and OI from the last completed daily candle before today (IST).
 * Upstox's historical-candle API is rate limited and shared with the options candle backfill, so this yields to it:
 * nothing until prevDayStartDelaySeconds after the worker started, one request at a time with a gap, and on any failure
 * the rest waits prevDayBackoffSeconds.
 */
async function loadPrevDay(contracts: FuturesContractDto[], token: string, now: number, cfg: MarketDataConfig): Promise<void> {
  if (state.prevDayLoading) return;
  const today = istDateKey(new Date(now));
  await restorePrevDay(today);
  const todo = contracts.filter((c) => state.prevDay.get(c.instrumentKey)?.day !== today);
  if (todo.length === 0) return;
  if (now - state.startedAt < cfg.prevDayStartDelaySeconds * 1000) return;
  if (state.prevDayRetryAt !== null && now < state.prevDayRetryAt) return;
  state.prevDayLoading = true;
  const from = istDateKey(new Date(now - 15 * 86_400_000));
  try {
    for (const contract of todo) {
      try {
        const response = await upstoxClient.getHistoricalCandles(contract.instrumentKey, "days", "1", today, from, token);
        const candles = (response.data?.candles ?? [])
          .map((t) => ({ day: istDateKey(new Date(t[0])), close: num(t[4]), oi: num(t[6]) }))
          .filter((c) => c.day < today)
          .sort((a, b) => b.day.localeCompare(a.day));
        const last = candles[0];
        state.prevDay.set(contract.instrumentKey, { day: today, value: { close: last?.close ?? null, oi: last?.oi ?? null } });
        state.prevDayFailures = 0;
        state.prevDayRetryAt = null;
      } catch {
        // Probably rate limited: stop and leave the rest for later rather than add to the pressure.
        // Backoff doubles from 2 minutes up to prevDayBackoffSeconds; a successful request resets it.
        state.prevDayFailures++;
        const backoffSeconds = Math.min(cfg.prevDayBackoffSeconds, 120 * 2 ** (state.prevDayFailures - 1));
        state.prevDayRetryAt = Date.now() + backoffSeconds * 1000;
        logger.warn({ loaded: state.prevDay.size, retryAt: new Date(state.prevDayRetryAt).toISOString() }, "Futures previous-day data paused (historical API refused)");
        return;
      }
      await sleep(cfg.prevDayRequestGapMs);
    }
  } finally {
    state.prevDayLoading = false;
    await savePrevDay(today);
  }
}

/** One polling cycle. Exported for the worker and for tests. */
export async function pollOnce(now = Date.now()): Promise<void> {
  if (!(await isEnabled("FUTURES_MARKET_DATA_ENABLED"))) {
    if (state.quotes.size > 0 || state.lastPollAt !== null) resetState();
    return;
  }
  if (state.polling) return;
  if (state.pausedUntil !== null && now < state.pausedUntil) return;
  const marketOpen = isIndianMarketOpen(new Date(now));
  if (marketOpen) state.closedSnapshotTaken = false;
  else if (state.closedSnapshotTaken) return;

  state.polling = true;
  state.lastPollAt = now;
  const cfg = await config();
  try {
    const contracts = (await listContracts(now)).filter((c) => cfg.contractMonths.includes(c.contractMonth));
    state.contractsTracked = contracts.length;
    const connection = await connectionRepository.findAnyConnected();
    if (!connection?.accessToken) throw new Error("No connected Upstox account on the server - futures quotes need one");
    const keys = contracts.map((c) => c.instrumentKey);
    for (let i = 0; i < keys.length; i += MAX_KEYS_PER_REQUEST) {
      const response = await upstoxClient.getFullQuote(keys.slice(i, i + MAX_KEYS_PER_REQUEST), connection.accessToken);
      const receivedAt = Date.now();
      // The response is keyed by trading symbol; instrument_token is the instrument key.
      for (const raw of Object.values(response.data ?? {}) as unknown as RawFuturesQuote[]) {
        if (!raw?.instrument_token || positive(raw.last_price) === null) continue;
        const held = state.quotes.get(raw.instrument_token);
        const rawTs = raw.timestamp ? Date.parse(raw.timestamp) : NaN;
        const oiTimestamp = Number.isFinite(rawTs) ? rawTs : null;
        const observations = [...(held?.observations ?? []), { time: receivedAt, price: raw.last_price, oi: num(raw.oi), oiTimestamp, instrumentKey: raw.instrument_token }].slice(-cfg.oiObservationWindow);
        state.quotes.set(raw.instrument_token, { raw, receivedAt, observations });
      }
    }
    void loadPrevDay(contracts, connection.accessToken, now, cfg);
    state.lastSuccessAt = Date.now();
    state.lastError = null;
    state.consecutiveFailures = 0;
    await recordOiSnapshots(now).catch((error) => logger.warn({ error }, "Futures OI snapshot not recorded"));
    if (!marketOpen) state.closedSnapshotTaken = true;
  } catch (error) {
    state.lastError = error instanceof Error ? error.message : String(error);
    state.consecutiveFailures++;
    if (state.consecutiveFailures >= cfg.circuitBreakerFailures) {
      state.pausedUntil = now + cfg.circuitBreakerPauseSeconds * 1000;
      state.consecutiveFailures = 0;
      logger.warn({ error: state.lastError, pausedUntil: new Date(state.pausedUntil).toISOString() }, "Futures market data paused after repeated failures");
    } else {
      logger.warn({ error: state.lastError }, "Futures market data poll failed");
    }
  } finally {
    state.polling = false;
  }
}

export interface MarketDataQuery {
  segment?: FuturesSegment;
  symbols?: string[];
  contractMonths?: ContractMonth[];
}

/** The current snapshot, filtered. Contracts not yet quoted are omitted (never shown with made-up prices). */
// --- daily OI history -------------------------------------------------------------------------------------------------

const OI_SNAPSHOT_EVERY_MS = 5 * 60_000;
let lastOiSnapshotAt = 0;

/** Test hook. */
export function resetOiSnapshotThrottle(): void {
  lastOiSnapshotAt = 0;
}

/**
 * Keeps one row per contract per IST day with the latest OI, price, volume and basis (the last write of the day is the
 * close). Throttled to every 5 minutes; failures never interrupt quote polling. This is what makes OI-based
 * strategies testable on history later - nothing is back-filled or estimated.
 */
export async function recordOiSnapshots(now = Date.now()): Promise<number> {
  if (now - lastOiSnapshotAt < OI_SNAPSHOT_EVERY_MS || process.env.VITEST) return 0;
  lastOiSnapshotAt = now;
  const md = await getMarketData({}, now);
  const date = istDateKey(new Date(now));
  const big = (v: number | null) => (v === null || !Number.isFinite(v) ? null : BigInt(Math.round(v)));
  const rows = md.underlyings.flatMap((u) => u.contracts.filter((c) => Number.isFinite(c.ltp) && c.ltp > 0).map((c) => ({
    date, instrumentKey: c.instrumentKey, underlying: u.underlying, segment: u.segment, contractMonth: c.contractMonth, expiry: c.expiry, lotSize: c.lotSize,
    ltp: c.ltp, volume: big(c.volume), oi: big(c.oi), oiChange: big(c.oiChange), spot: c.spot, basis: c.basis, basisPct: c.basisPct, capturedAt: new Date(now),
  })));
  for (const r of rows) {
    const { date: d, instrumentKey, ...data } = r;
    await prisma.futuresOISnapshot.upsert({ where: { date_instrumentKey: { date: d, instrumentKey } }, create: r, update: data });
  }
  return rows.length;
}

export async function getMarketData(query: MarketDataQuery = {}, now = Date.now()): Promise<FuturesMarketDataDto> {
  const cfg = await config();
  const marketOpen = isIndianMarketOpen(new Date(now));
  const contracts = await listContracts(now);
  const wanted = (c: FuturesContractDto) =>
    (!query.segment || c.segment === query.segment) &&
    (!query.symbols?.length || query.symbols.includes(c.underlying)) &&
    (!query.contractMonths?.length || query.contractMonths.includes(c.contractMonth));
  const spotTimes = new Map<string, number>();
  const quotes: FuturesQuoteDto[] = [];
  for (const contract of contracts.filter(wanted)) {
    const held = state.quotes.get(contract.instrumentKey);
    if (!held) continue;
    const tick = contract.spotInstrumentKey ? getCurrentTick(contract.spotInstrumentKey) : undefined;
    const spot = tick && positive(tick.ltp) !== null ? { price: tick.ltp, time: tick.capturedAt instanceof Date ? tick.capturedAt.getTime() : now } : null;
    if (spot) spotTimes.set(contract.underlying, spot.time);
    quotes.push(buildQuoteSnapshot({
      contract, raw: held.raw, receivedAt: held.receivedAt, spot,
      prevDay: state.prevDay.get(contract.instrumentKey)?.value ?? null,
      observations: held.observations, config: cfg, riskFreeRate: env.market.riskFreeRate, marketOpen, now,
    }));
  }
  return {
    status: {
      marketOpen,
      polling: state.polling,
      lastPollAt: iso(state.lastPollAt),
      lastSuccessAt: iso(state.lastSuccessAt),
      lastError: state.lastError,
      pausedUntil: state.pausedUntil !== null && state.pausedUntil > now ? iso(state.pausedUntil) : null,
      contractsTracked: state.contractsTracked,
      quotesHeld: state.quotes.size,
      pollIntervalSeconds: cfg.pollIntervalSeconds,
      prevDay: (() => {
        const today = istDateKey(new Date(now));
        const tracked = contracts.filter((c) => cfg.contractMonths.includes(c.contractMonth));
        return {
          loaded: tracked.filter((c) => state.prevDay.get(c.instrumentKey)?.day === today).length,
          total: tracked.length,
          loading: state.prevDayLoading,
          startsAt: iso(state.startedAt + cfg.prevDayStartDelaySeconds * 1000 > now ? state.startedAt + cfg.prevDayStartDelaySeconds * 1000 : null),
          retryAt: iso(state.prevDayRetryAt !== null && state.prevDayRetryAt > now ? state.prevDayRetryAt : null),
        };
      })(),
    },
    underlyings: groupByUnderlying(quotes, spotTimes),
  };
}


/** The current snapshot of one contract (with depth), or null when it isn't being quoted. */
export async function getQuoteByKey(instrumentKey: string, now = Date.now()): Promise<FuturesQuoteDto | null> {
  const held = state.quotes.get(instrumentKey);
  if (!held) return null;
  const contract = (await listContracts(now)).find((c) => c.instrumentKey === instrumentKey);
  if (!contract) return null;
  const cfg = await config();
  const tick = contract.spotInstrumentKey ? getCurrentTick(contract.spotInstrumentKey) : undefined;
  const spot = tick && positive(tick.ltp) !== null ? { price: tick.ltp, time: tick.capturedAt instanceof Date ? tick.capturedAt.getTime() : now } : null;
  return buildQuoteSnapshot({
    contract, raw: held.raw, receivedAt: held.receivedAt, spot, prevDay: state.prevDay.get(instrumentKey)?.value ?? null,
    observations: held.observations, config: cfg, riskFreeRate: env.market.riskFreeRate, marketOpen: isIndianMarketOpen(new Date(now)), now,
  });
}
