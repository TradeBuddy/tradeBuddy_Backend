import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { prisma } from "../../../config/database.js";
import { logger } from "../../../utils/logger.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../../utils/errors.js";
import { getActive } from "../../../services/engineConfig.service.js";
import * as repo from "../repositories/futuresInstrument.repository.js";
import { aggregateTo4h, closedBars, toBars, type Timeframe } from "../calculations/candles.js";
import { computeMetrics, foldResults, verdictFor, type BacktestTrade } from "../calculations/backtestMetrics.js";
import { bySide, bySymbol, equityCurve, monthlyReturns, portfolioSummary } from "../calculations/backtestReport.js";
import { RADAR_CONFIG_KEY, type RadarConfig } from "../configurations/radar.config.js";
import { BACKTEST_CONFIG_KEY, backtestConfig, type BacktestConfig } from "../configurations/backtest.config.js";
import { backtestSymbol } from "../strategies/backtest.js";
import { P0_STRATEGIES } from "../strategies/p0.strategies.js";
import { PROFILE_TIMEFRAMES, type Profile } from "../strategies/types.js";
import type { Bar } from "../types/futures.types.js";
import { listContracts } from "./futuresContracts.service.js";

/**
 * Futures backtest runs (spec Part J), behind FUTURES_BACKTEST_ENABLED. One run at a time, in the background; the
 * loop yields between symbols so the API stays responsive. Reads stored candles only (no Upstox calls).
 */

export interface BacktestParams {
  profile: Profile;
  strategies?: string[];
  segment?: "INDEX" | "STOCK";
  symbols?: string[];
  /** IST calendar dates "YYYY-MM-DD"; signals are taken only inside [from, to]. Omitted = all stored history. */
  from?: string;
  to?: string;
  /** Starting capital for the equity curve, return and drawdown % (rupees). */
  capital?: number;
  /** FIXED_LOTS: `lots` per trade (default 1). RISK_PERCENT: lots so one trade risks `riskPercent` of capital. */
  sizing?: "FIXED_LOTS" | "RISK_PERCENT";
  lots?: number;
  riskPercent?: number;
  /** Overrides of the active backtest configuration for this run. */
  slippageBps?: number;
  exitAtTarget?: 1 | 2 | 3;
}

export const DEFAULT_CAPITAL = 500_000;
const MAX_STORED_TRADES = 5000;
const cancelled = new Set<string>();

const istStart = (date: string) => Date.parse(`${date}T00:00:00.000+05:30`);
const istEnd = (date: string) => Date.parse(`${date}T23:59:59.999+05:30`);

const HISTORY_DAYS = 1900;
const STALE_RUN_MS = 30 * 60_000;

export const ASSUMPTIONS = [
  "Spot candles stand in for the futures price (zero basis): futures candles aren't collected yet.",
  "No historical OI: the OI Buildup strategy (FUT-02) and the OI factor can't be tested.",
  "No historical sector, event or prediction-engine data; today's lot size used for the whole period.",
  "Entry at the next bar's open + slippage, skipped if outside the entry range; exits at stop / target / time with slippage and charges.",
  "A bar touching both stop and target counts as the stop; a gap through the stop exits at the open.",
  "Strategy parameters are fixed research values (nothing is fitted), so every period is out-of-sample; folds show stability over time.",
  "The equity curve realises each trade at its exit (no mark-to-market while open); trades in different symbols can overlap.",
];

async function loadBars(instrumentId: string, interval: string, hasVolume: boolean, now: number): Promise<Bar[]> {
  const rows = await repo.findCandles(instrumentId, interval, new Date(now - HISTORY_DAYS * 86_400_000), new Date(now));
  return toBars(rows, hasVolume);
}

async function barsFor(instrumentId: string, tf: Timeframe, hasVolume: boolean, now: number, cache: Map<string, Bar[]>): Promise<Bar[]> {
  const key = tf === "4hour" ? "1hour" : tf;
  if (!cache.has(key)) cache.set(key, closedBars(await loadBars(instrumentId, key, hasVolume, now), key as Timeframe, now));
  const base = cache.get(key)!;
  return tf === "4hour" ? aggregateTo4h(base, now) : base;
}

async function runJob(runId: string, params: BacktestParams): Promise<void> {
  const now = Date.now();
  const [radar, active] = await Promise.all([getActive<RadarConfig>(RADAR_CONFIG_KEY), getActive<BacktestConfig>(BACKTEST_CONFIG_KEY)]);
  void backtestConfig;
  const bt = { ...active, payload: { ...active.payload, ...(params.slippageBps !== undefined ? { slippageBps: params.slippageBps } : {}), ...(params.exitAtTarget ? { exitAtTarget: params.exitAtTarget } : {}) } };
  const capital = params.capital ?? DEFAULT_CAPITAL;
  const riskBudget = params.sizing === "RISK_PERCENT" ? (capital * (params.riskPercent ?? 1)) / 100 : null;
  const fixedLots = params.sizing === "RISK_PERCENT" ? 1 : Math.max(1, Math.floor(params.lots ?? 1));
  const window = params.from || params.to ? { from: params.from ? istStart(params.from) : 0, to: params.to ? istEnd(params.to) : now } : undefined;
  const strategies = P0_STRATEGIES.filter((s) => !params.strategies?.length || params.strategies.includes(s.id));
  const contracts = (await listContracts(now)).filter((c) => c.contractMonth === "CURRENT" && c.spotInstrumentKey &&
    (!params.segment || c.segment === params.segment) && (!params.symbols?.length || params.symbols.includes(c.underlying)));
  const ids = new Map((await repo.findIdsByKeys(contracts.map((c) => c.spotInstrumentKey!))).map((r) => [r.instrumentKey, r.id]));
  const tfs = PROFILE_TIMEFRAMES[params.profile];
  const trades: BacktestTrade[] = [];
  const coverage: Array<{ symbol: string; barsTested: number; from: string | null; to: string | null; trades: number }> = [];
  const skipped = { outsideEntryRange: 0, rewardRisk: 0, overnight: 0, tooLargeForCapital: 0 };
  let done = 0;
  for (const contract of contracts) {
    if (cancelled.has(runId)) {
      cancelled.delete(runId);
      await prisma.futuresBacktestRun.update({ where: { id: runId }, data: { status: "FAILED", error: "Cancelled", finishedAt: new Date(), results: { progress: { done, total: contracts.length } } } });
      return;
    }
    const spotId = ids.get(contract.spotInstrumentKey!);
    if (spotId) {
      const cache = new Map<string, Bar[]>();
      const hasVolume = contract.segment === "STOCK";
      const result = backtestSymbol({
        underlying: contract.underlying, segment: contract.segment, profile: params.profile,
        bars: {
          entry: await barsFor(spotId, tfs.entry, hasVolume, now, cache),
          confirmation: await barsFor(spotId, tfs.confirmation, hasVolume, now, cache),
          primary: await barsFor(spotId, tfs.primary, hasVolume, now, cache),
          daily: await barsFor(spotId, "day", hasVolume, now, cache),
        },
        lotSize: contract.lotSize, tickSize: contract.tickSize || 0.05, strategies, radar: radar.payload, backtest: bt.payload,
        window, riskBudget,
      });
      // Fixed sizing above one lot scales P&L and charges linearly (charges are proportional to turnover); R is unchanged.
      trades.push(...(fixedLots === 1 ? result.trades : result.trades.map((t) => ({ ...t, lots: fixedLots, grossPnl: Math.round(t.grossPnl * fixedLots * 100) / 100, charges: Math.round(t.charges * fixedLots * 100) / 100, netPnl: Math.round(t.netPnl * fixedLots * 100) / 100 }))));
      for (const k of Object.keys(skipped) as Array<keyof typeof skipped>) skipped[k] += result.skippedEntries[k];
      coverage.push({ symbol: contract.underlying, barsTested: result.barsTested, from: result.firstTested ? new Date(result.firstTested).toISOString() : null, to: result.lastTested ? new Date(result.lastTested).toISOString() : null, trades: result.trades.length });
    }
    done++;
    if (done % 5 === 0) await prisma.futuresBacktestRun.update({ where: { id: runId }, data: { results: { progress: { done, total: contracts.length } } } });
    await yieldToEventLoop();
  }

  const tested = coverage.filter((c) => c.from);
  const start = tested.length ? Math.min(...tested.map((c) => Date.parse(c.from!))) : window?.from ?? now;
  const end = tested.length ? Math.max(...tested.map((c) => Date.parse(c.to!))) : window?.to ?? now;
  const bootstrap = { iterations: bt.payload.bootstrapIterations, block: bt.payload.bootstrapBlock };
  const groups = new Map<string, BacktestTrade[]>();
  for (const t of trades) groups.set(`${t.strategyId}:${t.side}`, [...(groups.get(`${t.strategyId}:${t.side}`) ?? []), t]);
  const byStrategy = strategies.filter((s) => s.profiles.includes(params.profile)).flatMap((s) => (s.sides as Array<"BUY" | "SELL">).map((side) => {
    const list = groups.get(`${s.id}:${side}`) ?? [];
    const metrics = computeMetrics(list, bootstrap);
    const folds = foldResults(list, start, end, bt.payload.folds);
    return { strategyId: s.id, name: s.name, side, metrics, folds, ...verdictFor(metrics, folds, bt.payload), testable: s.id !== "FUT-02" };
  }));
  const overall = computeMetrics(trades, bootstrap);
  await prisma.futuresBacktestRun.update({
    where: { id: runId },
    data: {
      status: "DONE", finishedAt: new Date(),
      results: JSON.parse(JSON.stringify({
        period: { from: new Date(start).toISOString(), to: new Date(end).toISOString() },
        symbolsTested: tested.length, symbolsRequested: contracts.length,
        overall, byStrategy, coverage, skippedEntries: skipped,
        portfolio: portfolioSummary(trades, capital, start, end),
        equity: equityCurve(trades, capital, start),
        monthly: monthlyReturns(trades, capital),
        bySymbol: bySymbol(trades),
        bySide: bySide(trades),
        sizing: { capital, mode: params.sizing ?? "FIXED_LOTS", lots: fixedLots, riskPercent: params.sizing === "RISK_PERCENT" ? params.riskPercent ?? 1 : null, riskBudget },
        window: window ? { from: params.from ?? null, to: params.to ?? null } : null,
        trades: [...trades].sort((a, b) => b.exitTime - a.exitTime).slice(0, MAX_STORED_TRADES),
        tradesTruncated: trades.length > MAX_STORED_TRADES,
        settings: { backtest: bt.payload, readyScore: radar.payload.readyScore, minimumNetRewardRisk: radar.payload.minimumNetRewardRisk, atrStopMultiplier: radar.payload.atrStopMultiplier, configVersions: { radar: radar.version, backtest: bt.version } },
        assumptions: ASSUMPTIONS,
        sampleTrades: [...trades].sort((a, b) => b.exitTime - a.exitTime).slice(0, 200),
      })),
    },
  });
}

/** Starts a run in the background. Refuses while another is running. */
export async function startBacktest(userId: string, params: BacktestParams) {
  if (params.from && params.to && params.from > params.to) throw new BadRequestError("The start date is after the end date");
  const running = await prisma.futuresBacktestRun.findFirst({ where: { status: { in: ["QUEUED", "RUNNING"] } } });
  if (running && Date.now() - (running.startedAt ?? running.createdAt).getTime() < STALE_RUN_MS) {
    throw new ConflictError("A futures backtest is already running - try again when it finishes", { runId: running.id });
  }
  if (running) await prisma.futuresBacktestRun.update({ where: { id: running.id }, data: { status: "FAILED", error: "stale - abandoned" } });
  const run = await prisma.futuresBacktestRun.create({ data: { userId, status: "RUNNING", params: JSON.parse(JSON.stringify(params)), startedAt: new Date() } });
  void runJob(run.id, params).catch(async (error) => {
    logger.error({ error, runId: run.id }, "Futures backtest failed");
    await prisma.futuresBacktestRun.update({ where: { id: run.id }, data: { status: "FAILED", error: error instanceof Error ? error.message : String(error), finishedAt: new Date() } }).catch(() => undefined);
  });
  return run;
}

export async function listBacktests(limit = 20) {
  const rows = await prisma.futuresBacktestRun.findMany({ orderBy: { createdAt: "desc" }, take: limit });
  return rows.map((r) => {
    const results = (r.results ?? {}) as { overall?: { trades: number; expectancyR: number | null; totalNet: number }; byStrategy?: Array<{ verdict: string }>; progress?: unknown };
    return {
      id: r.id, status: r.status, params: r.params, createdAt: r.createdAt.toISOString(), finishedAt: r.finishedAt?.toISOString() ?? null, error: r.error,
      progress: results.progress ?? null, overall: results.overall ?? null, passed: results.byStrategy?.filter((s) => s.verdict === "PASS").length ?? null,
    };
  });
}

export async function getBacktest(id: string) {
  const run = await prisma.futuresBacktestRun.findUnique({ where: { id } });
  if (!run) throw new NotFoundError("Backtest run not found");
  return { ...run, createdAt: run.createdAt.toISOString(), startedAt: run.startedAt?.toISOString() ?? null, finishedAt: run.finishedAt?.toISOString() ?? null };
}

/** Stops a running backtest at the next symbol; it is kept, marked Cancelled. */
export async function cancelBacktest(id: string) {
  const run = await prisma.futuresBacktestRun.findUnique({ where: { id } });
  if (!run) throw new NotFoundError("Backtest run not found");
  if (run.status !== "RUNNING" && run.status !== "QUEUED") throw new ConflictError("This backtest has already finished");
  cancelled.add(id);
  return { id, cancelling: true };
}

/** Deletes a finished run (a running one must be cancelled first). */
export async function deleteBacktest(id: string) {
  const run = await prisma.futuresBacktestRun.findUnique({ where: { id } });
  if (!run) throw new NotFoundError("Backtest run not found");
  if (run.status === "RUNNING" || run.status === "QUEUED") throw new ConflictError("Cancel the backtest before deleting it");
  await prisma.futuresBacktestRun.delete({ where: { id } });
  return { id, deleted: true };
}
