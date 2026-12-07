import { prisma } from "../../../config/database.js";
import { logger } from "../../../utils/logger.js";
import { AppError, BadRequestError, ConflictError } from "../../../utils/errors.js";
import * as connectionRepository from "../../../repositories/connection.repository.js";
import * as instrumentRepository from "../../../repositories/instrument.repository.js";
import * as candleRepository from "../../../repositories/candle.repository.js";
import { syncHistoricalCandles, toDateOnly } from "../../../services/candleSync.service.js";
import * as upstoxClient from "../../../integrations/upstox/upstox.client.js";
import { isTradingDay } from "../../../services/exchangeCalendar.js";
import { listContracts } from "./futuresContracts.service.js";

/**
 * Price history for Futures research and validation. A backtest is only as long as the candles behind it: Intraday
 * enters on 15-minute bars, Swing on hourly bars, Positional on 4-hour bars built from hourly, with daily / weekly
 * context, regime, ATR stops and the NIFTY market filter on daily bars and India VIX on daily bars.
 *
 * Research targets (spec Phase 2): 15-minute 1-2 years, 1-hour 3 years, daily 5 years, weekly 5 years - for every
 * futures underlying, NIFTY and India VIX. What Upstox actually serves decides what is stored: a span it returns nothing
 * for is recorded as unavailable for that symbol + interval (never filled in or estimated).
 *
 * The load is incremental and resumable: for each symbol + interval it fetches only what's missing - the head (older
 * than the first stored candle) and the tail (newer than the last) - so a rerun after an interruption continues where
 * it stopped. Requests use the central Upstox account (the shared market-data source), are chunked to Upstox's
 * per-interval range limits, paced, retried after a rate limit (candleSync.fetchWithRateLimit), and upserted on
 * (instrument, interval, timestamp) - duplicates are impossible.
 */

type HistoryInterval = "day" | "week" | "1hour" | "15minute";
const DAY = 86_400_000;

/** Days of history per interval. `intradayYears` (1-2) sets the 15-minute span; the rest follow the research targets. */
export function historyPlan(intradayYears: number): Array<{ interval: HistoryInterval; days: number }> {
  const fifteen = Math.min(2, Math.max(1, Math.round(intradayYears)));
  return [
    { interval: "day", days: 5 * 365 + 1 },
    { interval: "week", days: 5 * 365 + 1 },
    { interval: "1hour", days: 3 * 365 + 1 },
    { interval: "15minute", days: fifteen * 365 },
  ];
}

/** Gaps smaller than this at either end aren't worth a request (weekends, a holiday, today's unfinished session). */
const EDGE_TOLERANCE_DAYS: Record<string, number> = { day: 4, week: 10, "1hour": 4, "15minute": 4, "5minute": 4 };

/**
 * Pure: the ranges still to fetch for one symbol + interval - everything when nothing is stored, else the head and/or
 * tail beyond the tolerance. `noDataBefore` = Upstox returned nothing before this date last time: don't ask again.
 */
export function missingRanges(
  target: { from: Date; to: Date },
  stored: { first: Date | null; last: Date | null },
  interval: string,
  noDataBefore: Date | null = null
): Array<{ from: Date; to: Date; part: "FULL" | "HEAD" | "TAIL" }> {
  const tol = (EDGE_TOLERANCE_DAYS[interval] ?? 4) * DAY;
  if (!stored.first || !stored.last) return [{ from: target.from, to: target.to, part: "FULL" }];
  const out: Array<{ from: Date; to: Date; part: "FULL" | "HEAD" | "TAIL" }> = [];
  const headFrom = noDataBefore && noDataBefore > target.from ? noDataBefore : target.from;
  if (stored.first.getTime() - headFrom.getTime() > tol) out.push({ from: headFrom, to: new Date(stored.first.getTime() - DAY), part: "HEAD" });
  if (target.to.getTime() - stored.last.getTime() > tol) out.push({ from: stored.last, to: target.to, part: "TAIL" });
  return out;
}

const SESSION_EXPIRED = "Upstox refused the history request - the central Upstox session has probably expired. Reconnect it in Admin > Live data and try again.";
const NOT_CONNECTED = "Price history needs the central Upstox account, which isn't connected. Connect it in Admin > Live data.";
const ABORT_AFTER_FAILED_SYMBOLS = 3;

export interface HistoryJobStatus {
  running: boolean;
  years: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  done: number;
  total: number;
  current: string | null;
  candlesStored: number;
  failedChunks: number;
  /** Symbol + interval pairs already complete (nothing to fetch). */
  skipped: number;
  /** Spans Upstox returned nothing for - recorded, never filled in. */
  unavailable: Array<{ symbol: string; interval: string; before: string }>;
  error: string | null;
}

const emptyJob = (): HistoryJobStatus => ({ running: false, years: null, startedAt: null, finishedAt: null, done: 0, total: 0, current: null, candlesStored: 0, failedChunks: 0, skipped: 0, unavailable: [], error: null });
let job: HistoryJobStatus = emptyJob();
/** `${instrumentKey}|${interval}` -> the earliest date Upstox has served (nothing before it). Survives reruns until restart. */
const noDataBefore = new Map<string, Date>();

export function historyJob(): HistoryJobStatus {
  return { ...job, unavailable: [...job.unavailable] };
}

/** Test hook. */
export function resetHistoryJob(): void {
  job = emptyJob();
  noDataBefore.clear();
}

/** The futures underlyings' spot instruments (NIFTY included) - one each, not one per contract month. */
async function underlyingKeys(now = Date.now()): Promise<Array<{ symbol: string; key: string }>> {
  const seen = new Map<string, string>();
  for (const c of await listContracts(now)) if (c.spotInstrumentKey && !seen.has(c.underlying)) seen.set(c.underlying, c.spotInstrumentKey);
  return [...seen.entries()].map(([symbol, key]) => ({ symbol, key }));
}

/**
 * Actual futures-contract instruments (current, next and far month) - their candles carry the real futures price and
 * open interest, unlike the spot proxy. Upstox's historical API serves an ACTIVE contract's candles from its listing;
 * expired contracts need Upstox's separate expired-instruments API, which isn't integrated (not fabricated here).
 */
export async function futuresContractKeys(now = Date.now()): Promise<Array<{ symbol: string; key: string }>> {
  return (await listContracts(now)).map((c) => ({ symbol: `${c.underlying} ${c.contractMonth.toLowerCase()} (${c.expiry})`, key: c.instrumentKey }));
}

/** Futures-contract history plan: a contract trades for about three months, so every interval covers ~100 days. */
export function futuresHistoryPlan(): Array<{ interval: "day" | "1hour" | "15minute" | "5minute"; days: number }> {
  return [{ interval: "day", days: 120 }, { interval: "1hour", days: 100 }, { interval: "15minute", days: 100 }, { interval: "5minute", days: 30 }];
}

/** India VIX feeds the daily VIX checks and regime only - daily and weekly history. */
async function vixKey(): Promise<{ symbol: string; key: string } | null> {
  const vix = await instrumentRepository.findBySymbol("INDIA VIX").catch(() => null);
  return vix ? { symbol: "INDIA VIX", key: vix.instrumentKey } : null;
}

export async function startHistoryLoad(userId: string, years: number, source: "SPOT" | "FUTURES" = "SPOT"): Promise<HistoryJobStatus> {
  if (job.running) throw new ConflictError("Price history is already loading - it continues in the background");
  // The central account is the platform's market-data source (users don't connect their own brokers).
  const connection = await connectionRepository.findAnyConnected();
  if (!connection?.accessToken) throw new AppError(NOT_CONNECTED, 400, "BROKER_NOT_CONNECTED");
  const symbols = source === "FUTURES" ? await futuresContractKeys() : await underlyingKeys();
  if (!symbols.length) throw new BadRequestError("No futures underlyings found - the instrument list hasn't synced yet");
  const vix = source === "SPOT" ? await vixKey() : null;
  const plan: Array<{ interval: string; days: number }> = source === "FUTURES" ? futuresHistoryPlan() : historyPlan(years);
  const steps = plan.flatMap((step) => [
    ...symbols.map((s) => ({ ...step, ...s })),
    ...(vix && (step.interval === "day" || step.interval === "week") ? [{ ...step, ...vix }] : []),
  ]);
  // One small request first: if Upstox refuses it (expired session, revoked app), say so now - not after hundreds of
  // failed chunks.
  try {
    const today = new Date();
    await upstoxClient.getHistoricalCandles(symbols[0].key, "days", "1", toDateOnly(today), toDateOnly(new Date(today.getTime() - 10 * DAY)), connection.accessToken);
  } catch (error) {
    if ((error as { status?: unknown }).status === 429) throw new AppError("Upstox is rate-limiting requests right now - try again in a few minutes", 429, "RATE_LIMITED");
    throw new AppError(SESSION_EXPIRED, 400, "BROKER_SESSION_EXPIRED");
  }
  logger.info({ userId, source, years, steps: steps.length }, "Futures price history load started");
  job = { ...emptyJob(), running: true, years, startedAt: new Date().toISOString(), total: steps.length };
  let failedInARow = 0;
  void (async () => {
    try {
      for (const s of steps) {
        job.current = `${s.symbol} · ${s.interval}`;
        let ok = true;
        try {
          const instrument = await instrumentRepository.findByInstrumentKey(s.key);
          const stored = instrument ? await candleRepository.storedRange(instrument.id, s.interval) : { first: null, last: null };
          const target = { from: new Date(Date.now() - s.days * DAY), to: new Date() };
          const ranges = missingRanges(target, stored, s.interval, noDataBefore.get(`${s.key}|${s.interval}`) ?? null);
          if (!ranges.length) job.skipped += 1;
          for (const range of ranges) {
            const result = await syncHistoricalCandles(s.key, s.interval, connection.accessToken, { fromDate: range.from, toDate: range.to });
            job.candlesStored += result.candlesStored;
            job.failedChunks += result.chunksFailed;
            if (result.chunksFetched === 0 && result.chunksFailed > 0) ok = false;
            // A clean head request with nothing in it: Upstox has no older data for this symbol + interval.
            if (range.part !== "TAIL" && result.chunksFailed === 0 && result.candlesStored === 0) {
              const before = range.part === "HEAD" ? stored.first! : range.to;
              noDataBefore.set(`${s.key}|${s.interval}`, before);
              job.unavailable.push({ symbol: s.symbol, interval: s.interval, before: before.toISOString().slice(0, 10) });
            }
          }
        } catch (error) {
          ok = false;
          job.failedChunks += 1;
          logger.warn({ error, symbol: s.symbol, interval: s.interval }, "Futures history load: one symbol failed - continuing");
        }
        job.done += 1;
        // Every request failing for several symbols in a row is the session or the API, not the data - stop.
        failedInARow = ok ? 0 : failedInARow + 1;
        if (failedInARow >= ABORT_AFTER_FAILED_SYMBOLS) throw new Error(SESSION_EXPIRED);
      }
    } catch (error) {
      job.error = error instanceof Error ? error.message : String(error);
      logger.error({ error }, "Futures history load failed");
    } finally {
      job.running = false;
      job.current = null;
      job.finishedAt = new Date().toISOString();
      logger.info({ ...historyJob() }, "Futures price history load finished");
    }
  })();
  return historyJob();
}

export interface IntervalCoverage {
  interval: string;
  symbols: number;
  /** Earliest stored candle of any symbol. */
  first: string | null;
  /** The date from which every covered symbol has candles (the latest first candle). */
  allFrom: string | null;
  last: string | null;
  candles: number;
  /** Research target span for this interval (days) and how many symbols reach back that far. */
  targetDays?: number;
  symbolsAtTarget?: number;
  /** Trading sessions (exchange calendar) between each symbol's first and last candle that have no candle at all. */
  missingSessions?: number;
  /** Symbols with at least one such gap, worst first (up to 5). */
  gappySymbols?: Array<{ symbol: string; missing: number }>;
  /** Hours since the newest candle, and whether that's older than the freshness limit for the interval. */
  lastAgeHours?: number | null;
  stale?: boolean;
}

/** Newest candle older than this = stale (covers a weekend plus a holiday). */
const STALE_AFTER_HOURS: Record<string, number> = { "15minute": 96, "1hour": 96, day: 120, week: 24 * 12 };

/** Pure: trading sessions (YYYY-MM-DD, IST) from `first` to `last` inclusive, by the exchange calendar. */
export function tradingSessionsBetween(first: Date, last: Date): number {
  let n = 0;
  const ist = (d: Date) => new Date(d.getTime() + 5.5 * 3_600_000);
  for (let t = Date.UTC(ist(first).getUTCFullYear(), ist(first).getUTCMonth(), ist(first).getUTCDate()); t <= ist(last).getTime(); t += DAY) {
    if (isTradingDay(new Date(t).toISOString().slice(0, 10))) n++;
  }
  return n;
}

/** Stored candle coverage of the futures underlyings (+ India VIX for daily / weekly), per interval the research reads. */
export async function historyCoverage(now = Date.now()): Promise<{ intervals: IntervalCoverage[]; symbols: number; futures: Awaited<ReturnType<typeof futuresCoverage>>; job: HistoryJobStatus }> {
  const symbols = await underlyingKeys();
  const vix = await vixKey();
  const plan = new Map(historyPlan(job.years ?? 2).map((p) => [p.interval as string, p.days]));
  const instruments = await prisma.instrument.findMany({ where: { instrumentKey: { in: [...symbols.map((s) => s.key), ...(vix ? [vix.key] : [])] } }, select: { id: true, symbol: true, instrumentKey: true } });
  const byId = new Map(instruments.map((i) => [i.id, i]));
  const intervals: IntervalCoverage[] = [];
  for (const interval of ["15minute", "1hour", "day", "week"]) {
    const ids = instruments.filter((i) => interval === "day" || interval === "week" || i.instrumentKey !== vix?.key).map((i) => i.id);
    const rows = ids.length
      ? await prisma.candle.groupBy({ by: ["instrumentId"], where: { instrumentId: { in: ids }, interval }, _min: { timestamp: true }, _max: { timestamp: true }, _count: { _all: true } })
      : [];
    const firsts = rows.map((r) => r._min.timestamp!.getTime());
    const lasts = rows.map((r) => r._max.timestamp!.getTime());
    const targetDays = plan.get(interval) ?? null;
    const targetFrom = targetDays === null ? null : now - targetDays * DAY + (EDGE_TOLERANCE_DAYS[interval] ?? 4) * DAY;
    // Missing sessions: distinct IST trading dates present vs. the exchange calendar between first and last (weekly
    // bars aren't per session, so they're not checked).
    let missingSessions: number | undefined;
    let gappySymbols: Array<{ symbol: string; missing: number }> | undefined;
    if (interval !== "week" && ids.length) {
      const present = await prisma.$queryRawUnsafe<Array<{ instrumentId: string; days: bigint }>>(
        `SELECT "instrumentId", COUNT(DISTINCT ("timestamp" AT TIME ZONE 'Asia/Kolkata')::date) AS days FROM "Candle" WHERE interval = $1 AND "instrumentId" = ANY($2::text[]) GROUP BY 1`,
        interval, ids
      );
      const days = new Map(present.map((p) => [p.instrumentId, Number(p.days)]));
      const gaps = rows.map((r) => ({ symbol: byId.get(r.instrumentId)?.symbol ?? r.instrumentId, missing: Math.max(0, tradingSessionsBetween(r._min.timestamp!, r._max.timestamp!) - (days.get(r.instrumentId) ?? 0)) }));
      missingSessions = gaps.reduce((sum, g) => sum + g.missing, 0);
      gappySymbols = gaps.filter((g) => g.missing > 0).sort((a, b) => b.missing - a.missing).slice(0, 5);
    }
    const lastMs = lasts.length ? Math.max(...lasts) : null;
    const lastAgeHours = lastMs === null ? null : Math.round((now - lastMs) / 3_600_000);
    intervals.push({
      interval,
      symbols: rows.length,
      first: firsts.length ? new Date(Math.min(...firsts)).toISOString() : null,
      allFrom: firsts.length ? new Date(Math.max(...firsts)).toISOString() : null,
      last: lastMs === null ? null : new Date(lastMs).toISOString(),
      candles: rows.reduce((s, r) => s + r._count._all, 0),
      ...(targetDays !== null ? { targetDays, symbolsAtTarget: firsts.filter((f) => targetFrom !== null && f <= targetFrom).length } : {}),
      ...(missingSessions !== undefined ? { missingSessions, gappySymbols } : {}),
      lastAgeHours,
      stale: lastAgeHours === null || lastAgeHours > (STALE_AFTER_HOURS[interval] ?? 96),
    });
  }
  return { intervals, symbols: symbols.length + (vix ? 1 : 0), futures: await futuresCoverage(), job: historyJob() };
}

/** Actual futures-contract candles stored (real futures prices + OI), per interval - shown next to the spot proxy. */
export async function futuresCoverage(): Promise<{ contracts: number; intervals: Array<IntervalCoverage & { withOpenInterest: number }> }> {
  const keys = await futuresContractKeys();
  const instruments = await prisma.instrument.findMany({ where: { instrumentKey: { in: keys.map((k) => k.key) } }, select: { id: true } });
  const ids = instruments.map((i) => i.id);
  const intervals: Array<IntervalCoverage & { withOpenInterest: number }> = [];
  for (const interval of ["5minute", "15minute", "1hour", "day"]) {
    const rows = ids.length ? await prisma.candle.groupBy({ by: ["instrumentId"], where: { instrumentId: { in: ids }, interval }, _min: { timestamp: true }, _max: { timestamp: true }, _count: { _all: true, openInterest: true } }) : [];
    const firsts = rows.map((r) => r._min.timestamp!.getTime()), lasts = rows.map((r) => r._max.timestamp!.getTime());
    intervals.push({
      interval, symbols: rows.length,
      first: firsts.length ? new Date(Math.min(...firsts)).toISOString() : null, allFrom: firsts.length ? new Date(Math.max(...firsts)).toISOString() : null,
      last: lasts.length ? new Date(Math.max(...lasts)).toISOString() : null,
      candles: rows.reduce((a, r) => a + r._count._all, 0), withOpenInterest: rows.reduce((a, r) => a + r._count.openInterest, 0),
    });
  }
  return { contracts: keys.length, intervals };
}
