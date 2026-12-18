import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { BadRequestError, NotFoundError } from "../utils/errors.js";
import { CANDLE_INTERVALS, isCandleInterval, type CandleInterval } from "../constants/candleIntervals.js";
import { mapCandleTuple } from "../integrations/upstox/upstox.mapper.js";
import * as upstoxClient from "../integrations/upstox/upstox.client.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import * as candleRepository from "../repositories/candle.repository.js";
import { DEFAULT_TIMEFRAME_PROFILES, TIMEFRAME_LOOKBACK_DAYS, type Timeframe } from "./traderProfile.js";
import { MIN_ANALYSIS_BARS } from "./timeframeAnalysis.js";
import { checkCandles } from "./dataQuality.js";
import { istDateKey } from "../utils/marketHours.js";

export interface CandleSyncResult {
  instrumentKey: string;
  interval: CandleInterval;
  mode: "backfill" | "incremental";
  chunksFetched: number;
  chunksFailed: number;
  candlesStored: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One pair per second in the periodic round. */
const INCREMENTAL_PAUSE_MS = 1000;
let incrementalRunning = false;
/** Day on which each pair had its complete download after the close. */
const finalSync = new Map<string, string>();

/** Day on which each instrument + interval last had its finished days downloaded. The day turns at 06:00 IST, when yesterday is certainly available. */
const historyFetched = new Map<string, string>();
const historyDayKey = (now: Date) => istDateKey(new Date(now.getTime() - 6 * 3_600_000));

/** Rate-limit handling for history requests: retries per chunk, and the longest single wait honoured. */
export const RATE_LIMIT_RETRIES = 4;
const MAX_RATE_LIMIT_WAIT_MS = 10 * 60_000;
const DEFAULT_RATE_LIMIT_WAIT_MS = 30_000;

/**
 * One history request, retried on a 429 (Upstox / Cloudflare rate limit) after the server's Retry-After - or an
 * exponential 30s, 60s, 120s... when none is sent - so a throttled backfill slows down instead of silently dropping the
 * chunk. Any other error is thrown at once. `wait` is injectable for tests.
 */
export async function fetchWithRateLimit<T>(request: () => Promise<T>, wait: (ms: number) => Promise<void> = sleep, retries = RATE_LIMIT_RETRIES): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      // Duck-typed (UpstoxHistoryError's status / retryAfterMs) so a mocked client module can't break the check.
      const { status, retryAfterMs } = (error ?? {}) as { status?: unknown; retryAfterMs?: unknown };
      if (status !== 429 || attempt >= retries) throw error;
      const ms = Math.min(typeof retryAfterMs === "number" ? retryAfterMs : DEFAULT_RATE_LIMIT_WAIT_MS * 2 ** attempt, MAX_RATE_LIMIT_WAIT_MS);
      logger.warn({ attempt: attempt + 1, waitSeconds: Math.round(ms / 1000) }, "Upstox rate limit - waiting before retrying the history request");
      await wait(ms);
    }
  }
}

export function toDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Splits [from, to] into ascending chunkDays-sized windows - Upstox's date params are inclusive day boundaries. */
export function buildDateChunks(
  from: Date,
  to: Date,
  chunkDays: number
): Array<{ from: string; to: string }> {
  const chunks: Array<{ from: string; to: string }> = [];
  let chunkStart = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  const end = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate()));

  while (chunkStart <= end) {
    const chunkEnd = new Date(chunkStart);
    chunkEnd.setUTCDate(chunkEnd.getUTCDate() + chunkDays - 1);
    if (chunkEnd > end) {
      chunkEnd.setTime(end.getTime());
    }

    chunks.push({ from: toDateOnly(chunkStart), to: toDateOnly(chunkEnd) });

    chunkStart = new Date(chunkEnd);
    chunkStart.setUTCDate(chunkStart.getUTCDate() + 1);
  }

  return chunks;
}

/**
 * Backfills or incrementally updates stored candles for one
 * instrument+interval. Safe to call repeatedly: if no candles are stored
 * yet it runs a chunked, rate-limited backfill; if some are already
 * stored it only fetches from the latest stored candle onward. The
 * repository layer skips duplicates and corrects candles that were saved
 * while still forming, so overlapping ranges are harmless.
 *
 * `maxLookbackDays`, when given, caps how far back a *fresh* backfill
 * goes (still never more than historicalYears) - the on-demand lazy sync
 * triggered by someone just opening a chart passes a small cap here, so
 * clicking "1m" doesn't kick off a 2-year, 1-minute-candle backfill just
 * to render the last couple of days. The explicit CLI backfill
 * (scripts/syncCandles.ts) omits it and gets the full historicalYears.
 */
export async function syncHistoricalCandles(
  instrumentKey: string,
  interval: string,
  accessToken: string,
  options?: { maxLookbackDays?: number; fromDate?: Date; /** End of a ranged fetch (inclusive day); default today. */ toDate?: Date }
): Promise<CandleSyncResult> {
  if (!isCandleInterval(interval)) {
    throw new BadRequestError(`Unsupported candle interval: ${interval}`);
  }

  const config = CANDLE_INTERVALS[interval];

  const instrument = await instrumentRepository.findByInstrumentKey(instrumentKey);
  if (!instrument) {
    throw new NotFoundError(`Instrument '${instrumentKey}' not found`);
  }

  const latest = await candleRepository.findLatestTimestamp(instrument.id, interval);
  const today = new Date();
  const mode: CandleSyncResult["mode"] = latest ? "incremental" : "backfill";

  // fromDate forces a ranged fetch even when candles exist - used to fill a
  // window that's too thin (re-keyed instrument, old history); duplicates
  // are skipped at the repository layer.
  const rangeStart = options?.fromDate
    ? options.fromDate
    : latest
    ? latest
    : (() => {
        const fullHistoryStart = new Date(today);
        fullHistoryStart.setUTCFullYear(fullHistoryStart.getUTCFullYear() - env.candle.historicalYears);

        if (!options?.maxLookbackDays) {
          return fullHistoryStart;
        }

        const cappedStart = new Date(today);
        cappedStart.setUTCDate(cappedStart.getUTCDate() - options.maxLookbackDays);

        // The cap only ever shortens the range, never extends it past historicalYears.
        return cappedStart > fullHistoryStart ? cappedStart : fullHistoryStart;
      })();

  // Finished days only need downloading once a day: after that, only today's candles change (fetched further down).
  const historyKey = `${instrument.id}|${interval}`;
  const historyDay = historyDayKey(today);
  const historyDone = !options && latest !== null && historyFetched.get(historyKey) === historyDay;

  const rangeEnd = options?.toDate && options.toDate < today ? options.toDate : today;
  const chunks = historyDone ? [] : buildDateChunks(rangeStart, rangeEnd, config.chunkDays);

  let chunksFetched = 0;
  let chunksFailed = 0;
  let candlesStored = 0;

  logger.info(
    {
      instrumentKey,
      interval,
      mode,
      chunkCount: chunks.length,
      from: toDateOnly(rangeStart),
      to: toDateOnly(today),
    },
    "Starting candle sync"
  );

  for (const chunk of chunks) {
    try {
      const response = await fetchWithRateLimit(() =>
        upstoxClient.getHistoricalCandles(instrument.instrumentKey, config.unit, config.value, chunk.to, chunk.from, accessToken)
      );

      const rawCandles = (response.data?.candles ?? []).map(mapCandleTuple);
      const intervalMins = config.unit === "minutes" ? Number(config.value) : config.unit === "hours" ? Number(config.value) * 60 : 375;
      const dqIssues = rawCandles.length
        ? checkCandles(rawCandles.map((c) => ({ t: c.timestamp.getTime(), o: c.open, h: c.high, l: c.low, c: c.close, v: c.volume, oi: c.openInterest })), { intervalMinutes: intervalMins })
        : [];
      const blockedTimes = new Set(dqIssues.filter((i) => i.code === "NON_POSITIVE_PRICE" || i.code === "INVALID_OHLC" || i.code === "NEGATIVE_VOLUME").map((i) => i.at));
      if (blockedTimes.size > 0) {
        logger.warn({ instrumentKey, interval, droppedCount: blockedTimes.size, issues: dqIssues.filter((i) => i.severity === "BLOCK").slice(0, 5) }, "Dropped malformed candles before persistence");
      }
      const candles = blockedTimes.size ? rawCandles.filter((c) => !blockedTimes.has(c.timestamp.getTime())) : rawCandles;

      if (candles.length > 0) {
        candlesStored += await candleRepository.upsertMany(instrument.id, interval, candles);
      }

      chunksFetched += 1;
    } catch (error) {
      // One bad chunk (a transient Upstox error, a rate-limit hit) doesn't
      // abort the whole backfill - log it and keep going with the rest of
      // the date range, matching the rest of this codebase's tolerance
      // for partial failures in multi-step sync jobs.
      chunksFailed += 1;
      logger.error(
        { error, instrumentKey, interval, chunk },
        "Candle chunk sync failed - continuing with next chunk"
      );
    }

    if (chunks.length > 1) {
      await sleep(env.candle.requestDelayMs);
    }
  }

  if (!options && chunksFailed === 0) historyFetched.set(historyKey, historyDay);

  // Today's still-forming candles only when the range reaches today (a backfill of an older gap doesn't need them).
  if (config.supportsIntraday && rangeEnd === today) {
    try {
      const intraday = await fetchWithRateLimit(() =>
        upstoxClient.getIntradayCandles(instrument.instrumentKey, config.unit, config.value, accessToken)
      );

      const candles = (intraday.data?.candles ?? []).map(mapCandleTuple);

      if (candles.length > 0) {
        candlesStored += await candleRepository.upsertMany(instrument.id, interval, candles);
      }
    } catch (error) {
      chunksFailed += 1;
      logger.error({ error, instrumentKey, interval }, "Intraday candle sync failed");
    }
  }

  logger.info(
    { instrumentKey, interval, mode, chunksFetched, chunksFailed, candlesStored },
    "Candle sync finished"
  );

  return { instrumentKey, interval, mode, chunksFetched, chunksFailed, candlesStored };
}

/**
 * Re-syncs every instrument+interval pair that already has at least one
 * stored candle (i.e. was explicitly backfilled at some point). Never
 * starts a fresh 2-year backfill for an instrument that's never been
 * synced - that only happens via an explicit `syncHistoricalCandles` call
 * (the CLI script), not automatically. Intended for a periodic background
 * job to keep already-tracked candles current.
 *
 * Upstox allows about 2,000 requests per 30 minutes and then blocks every candle download for minutes (17 Dec 2026:
 * 1,382 pairs, two requests each, in overlapping rounds - today's candles stopped at 14:15). So: one round at a time,
 * one pair per second, indices and stocks before futures. Options are left out - derivativeHistory.service.ts downloads
 * the live ones after each close, and signals build their minute bars from live prices.
 */
export async function runIncrementalSyncForTrackedCandles(accessToken: string, pauseMs = INCREMENTAL_PAUSE_MS): Promise<void> {
  if (incrementalRunning) return;
  incrementalRunning = true;
  try {
    await syncTrackedPairs(accessToken, pauseMs);
  } finally {
    incrementalRunning = false;
  }
}

async function syncTrackedPairs(accessToken: string, pauseMs: number): Promise<void> {
  const today = istDateKey(new Date());
  const instruments = new Map<string, Awaited<ReturnType<typeof instrumentRepository.findById>>>();
  const spot: Array<{ instrumentId: string; interval: string }> = [];
  const futures: typeof spot = [];
  for (const pair of await candleRepository.findDistinctSyncedPairs()) {
    if (!isCandleInterval(pair.interval)) continue;
    if (!instruments.has(pair.instrumentId)) instruments.set(pair.instrumentId, await instrumentRepository.findById(pair.instrumentId));
    const instrument = instruments.get(pair.instrumentId);
    if (!instrument?.isActive || instrument.instrumentType === "OPTION") continue;
    if (instrument.expiry && istDateKey(instrument.expiry) < today) continue;
    (instrument.instrumentType === "FUTURE" ? futures : spot).push(pair);
  }

  for (const pair of [...spot, ...futures]) {
    const instrument = instruments.get(pair.instrumentId)!;
    // From 16:15 IST the day's candles are final: one complete download is enough until the next day.
    const key = `${pair.instrumentId}|${pair.interval}`;
    const day = istDateKey(new Date());
    const dayFinal = Date.now() >= Date.parse(`${day}T16:15:00+05:30`);
    if (dayFinal && finalSync.get(key) === day) continue;
    try {
      const result = await syncHistoricalCandles(instrument.instrumentKey, pair.interval, accessToken);
      if (dayFinal && result.chunksFailed === 0) finalSync.set(key, day);
    } catch (error) {
      logger.error(
        { error, instrumentKey: instrument.instrumentKey, interval: pair.interval },
        "Periodic candle sync failed for instrument"
      );
    }
    await sleep(pauseMs);
  }
}

/**
 * Every timeframe a trader-type profile reads, over the window the timeframe engine reads it, with the
 * MIN_ANALYSIS_BARS it needs (4h is built from 1h: four hourly bars per 4h bar, as timeframeSignal's thin check).
 * Without it a stock's first reads on 1m/5m/15m, 4h, 1W or 1M are INSUFFICIENT - an AVOID (DATA) verdict on the
 * radar - until an on-demand fetch, queued one symbol at a time, reaches it.
 */
function timeframeHistory(): Array<{ interval: string; lookbackDays: number; minBars: number }> {
  const needs = new Map<string, { interval: string; lookbackDays: number; minBars: number }>();
  for (const tf of new Set<Timeframe>(Object.values(DEFAULT_TIMEFRAME_PROFILES).flatMap((profile) => [profile.primary, profile.confirmation, profile.entry]))) {
    const need = { interval: tf === "4hour" ? "1hour" : tf, lookbackDays: TIMEFRAME_LOOKBACK_DAYS[tf], minBars: MIN_ANALYSIS_BARS * (tf === "4hour" ? 4 : 1) };
    // 1h and 4h read the same hourly window - one need, with the larger bar count.
    const key = `${need.interval}|${need.lookbackDays}`;
    needs.set(key, { ...need, minBars: Math.max(need.minBars, needs.get(key)?.minBars ?? 0) });
  }
  return [...needs.values()];
}

/**
 * What the radar reads per tracked underlying, and the least it needs in
 * that window: ~400 days of daily bars (about 270 sessions - SMA200, ADX, a
 * year of vol rank), the last 10 days of hourly bars, and each trader-type
 * timeframe's history.
 */
const REQUIRED_HISTORY: Array<{ interval: string; lookbackDays: number; minBars: number }> = [
  { interval: "day", lookbackDays: 400, minBars: 200 },
  { interval: "1hour", lookbackDays: 10, minBars: 6 },
  ...timeframeHistory().filter((need) => !(need.interval === "day" && need.lookbackDays <= 400)),
];

/** A pair that was just fetched and is still thin (a new listing) isn't re-fetched every tick. */
const RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
const lastAttempt = new Map<string, number>();

let historyCheckRunning = false;

/** Test hook. */
export function resetRequiredHistoryState(): void {
  lastAttempt.clear();
  historyFetched.clear();
  finalSync.clear();
  historyCheckRunning = false;
}

/**
 * Self-healing history: any tracked underlying (and India VIX, the index
 * IV-rank source) whose ACTIVE instrument row has too few candles inside
 * the window the radar reads gets that window fetched. Counting the window
 * (not "any candle ever") also covers a re-keyed instrument whose history
 * sits on its old, now-inactive row, and history that stopped long ago.
 * Without this the radar answers INSUFFICIENT_HISTORY ("0/50 bars") for
 * every symbol until someone runs `npm run sync:candles` by hand.
 * Overlapping calls are skipped; a pair still thin after a fetch waits 24h.
 * Returns how many instrument/interval pairs were fetched.
 */
export async function ensureRequiredHistory(accessToken: string, now = new Date()): Promise<number> {
  if (historyCheckRunning) return 0;
  historyCheckRunning = true;
  let backfilled = 0;
  try {
    const tracked = await instrumentRepository.findTrackedUnderlyings();
    const vix = await instrumentRepository.findBySymbol("INDIA VIX").catch(() => null);
    const instruments = vix && !tracked.some((instrument) => instrument.id === vix.id) ? [...tracked, vix] : tracked;

    for (const instrument of instruments) {
      for (const { interval, lookbackDays, minBars } of REQUIRED_HISTORY) {
        // VIX only feeds the daily IV rank.
        if (instrument.id === vix?.id && interval !== "day") continue;
        const windowStart = new Date(now.getTime() - lookbackDays * 86_400_000);
        if ((await candleRepository.countInRange(instrument.id, interval, windowStart, now)) >= minBars) continue;
        const key = `${instrument.id}|${interval}|${lookbackDays}`;
        if (now.getTime() - (lastAttempt.get(key) ?? 0) < RETRY_AFTER_MS) continue;
        lastAttempt.set(key, now.getTime());
        try {
          await syncHistoricalCandles(instrument.instrumentKey, interval, accessToken, { fromDate: windowStart });
          backfilled++;
        } catch (error) {
          logger.error({ error, instrumentKey: instrument.instrumentKey, interval }, "Required-history backfill failed for instrument");
        }
      }
    }
    if (backfilled > 0) logger.info({ backfilled }, "Backfilled missing candle history for tracked underlyings");
    return backfilled;
  } finally {
    historyCheckRunning = false;
  }
}
