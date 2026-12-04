import { prisma } from "../../../config/database.js";
import { logger } from "../../../utils/logger.js";
import { AppError, BadRequestError, ConflictError } from "../../../utils/errors.js";
import * as connectionRepository from "../../../repositories/connection.repository.js";
import { syncHistoricalCandles, toDateOnly } from "../../../services/candleSync.service.js";
import * as upstoxClient from "../../../integrations/upstox/upstox.client.js";
import { listContracts } from "./futuresContracts.service.js";

/**
 * Price history for Futures backtesting. A backtest is only as long as the candles behind it: Swing enters on hourly
 * bars, Intraday on 15-minute bars, Positional on 4-hour bars built from hourly. This loads that history from Upstox
 * (the caller's own connection - never someone else's) through the shared candle sync, which chunks requests to
 * Upstox's per-interval limits, paces them and skips duplicates. One load at a time; progress is kept in memory.
 */

/** How far back each interval is loaded, by the requested years. 15-minute stays at one year (25-day chunks). */
export function historyPlan(years: number): Array<{ interval: "day" | "week" | "1hour" | "15minute"; days: number }> {
  return [
    { interval: "day", days: Math.round((years + 1) * 365) },
    { interval: "week", days: Math.round((years + 2) * 365) },
    { interval: "1hour", days: Math.round(years * 365) },
    { interval: "15minute", days: 365 },
  ];
}

const SESSION_EXPIRED = "Upstox refused the history request - your Upstox session has probably expired. Reconnect Upstox and try again.";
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
  error: string | null;
}

let job: HistoryJobStatus = { running: false, years: null, startedAt: null, finishedAt: null, done: 0, total: 0, current: null, candlesStored: 0, failedChunks: 0, error: null };

export function historyJob(): HistoryJobStatus {
  return { ...job };
}

/** Test hook. */
export function resetHistoryJob(): void {
  job = { running: false, years: null, startedAt: null, finishedAt: null, done: 0, total: 0, current: null, candlesStored: 0, failedChunks: 0, error: null };
}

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

export async function startHistoryLoad(userId: string, years: number, source: "SPOT" | "FUTURES" = "SPOT"): Promise<HistoryJobStatus> {
  if (job.running) throw new ConflictError("Price history is already loading - it continues in the background");
  const connection = await connectionRepository.findActiveByUserId(userId);
  if (!connection?.accessToken) throw new AppError("Price history needs live market data, which is unavailable right now. Please contact your admin.", 400, "BROKER_NOT_CONNECTED");
  if (connection.tokenExpiresAt && connection.tokenExpiresAt.getTime() <= Date.now()) throw new AppError(SESSION_EXPIRED, 400, "BROKER_SESSION_EXPIRED");
  const symbols = source === "FUTURES" ? await futuresContractKeys() : await underlyingKeys();
  if (!symbols.length) throw new BadRequestError("No futures underlyings found - the instrument list hasn't synced yet");
  const plan: Array<{ interval: string; days: number }> = source === "FUTURES" ? futuresHistoryPlan() : historyPlan(years);
  // One small request first: if Upstox refuses it (expired session, revoked app), say so now - not after hundreds of
  // failed chunks.
  try {
    const today = new Date();
    await upstoxClient.getHistoricalCandles(symbols[0].key, "days", "1", toDateOnly(today), toDateOnly(new Date(today.getTime() - 10 * 86_400_000)), connection.accessToken);
  } catch {
    throw new AppError(SESSION_EXPIRED, 400, "BROKER_SESSION_EXPIRED");
  }
  job = { running: true, years, startedAt: new Date().toISOString(), finishedAt: null, done: 0, total: symbols.length * plan.length, current: null, candlesStored: 0, failedChunks: 0, error: null };
  let failedInARow = 0;
  void (async () => {
    try {
      for (const step of plan) {
        const fromDate = new Date(Date.now() - step.days * 86_400_000);
        for (const s of symbols) {
          job.current = `${s.symbol} · ${step.interval}`;
          let ok = false;
          try {
            const result = await syncHistoricalCandles(s.key, step.interval, connection.accessToken, { fromDate });
            job.candlesStored += result.candlesStored;
            job.failedChunks += result.chunksFailed;
            ok = result.chunksFetched > 0;
          } catch (error) {
            job.failedChunks += 1;
            logger.warn({ error, symbol: s.symbol, interval: step.interval }, "Futures history load: one symbol failed - continuing");
          }
          job.done += 1;
          // Every request failing for several symbols in a row is the session or the API, not the data - stop.
          failedInARow = ok ? 0 : failedInARow + 1;
          if (failedInARow >= ABORT_AFTER_FAILED_SYMBOLS) throw new Error(SESSION_EXPIRED);
        }
      }
    } catch (error) {
      job.error = error instanceof Error ? error.message : String(error);
      logger.error({ error }, "Futures history load failed");
    } finally {
      job.running = false;
      job.current = null;
      job.finishedAt = new Date().toISOString();
    }
  })();
  return { ...job };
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
}

/** Stored candle coverage of the futures underlyings, per interval the backtest reads. */
export async function historyCoverage(): Promise<{ intervals: IntervalCoverage[]; symbols: number; futures: Awaited<ReturnType<typeof futuresCoverage>>; job: HistoryJobStatus }> {
  const symbols = await underlyingKeys();
  const instruments = await prisma.instrument.findMany({ where: { instrumentKey: { in: symbols.map((s) => s.key) } }, select: { id: true } });
  const ids = instruments.map((i) => i.id);
  const intervals: IntervalCoverage[] = [];
  for (const interval of ["15minute", "1hour", "day", "week"]) {
    const rows = ids.length
      ? await prisma.candle.groupBy({ by: ["instrumentId"], where: { instrumentId: { in: ids }, interval }, _min: { timestamp: true }, _max: { timestamp: true }, _count: { _all: true } })
      : [];
    const firsts = rows.map((r) => r._min.timestamp!.getTime());
    const lasts = rows.map((r) => r._max.timestamp!.getTime());
    intervals.push({
      interval,
      symbols: rows.length,
      first: firsts.length ? new Date(Math.min(...firsts)).toISOString() : null,
      allFrom: firsts.length ? new Date(Math.max(...firsts)).toISOString() : null,
      last: lasts.length ? new Date(Math.max(...lasts)).toISOString() : null,
      candles: rows.reduce((s, r) => s + r._count._all, 0),
    });
  }
  return { intervals, symbols: symbols.length, futures: await futuresCoverage(), job: historyJob() };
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
