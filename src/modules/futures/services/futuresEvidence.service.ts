import { prisma } from "../../../config/database.js";
import { logger } from "../../../utils/logger.js";
import { isEnabled } from "../../../services/featureFlags.service.js";
import { getActive } from "../../../services/engineConfig.service.js";
import { isIndianMarketOpen } from "../../../utils/marketHours.js";
import { startDailyIstJob } from "../../../utils/dailySchedule.js";
import { RADAR_CONFIG_KEY, type RadarConfig } from "../configurations/radar.config.js";
import type { Profile, Side } from "../strategies/types.js";
import type { BacktestEvidence, TradeOutcomeModel } from "../types/radar.types.js";
import { getBacktest, startBacktest } from "./futuresBacktest.service.js";
import { checksFromJson, lifecycleOf, type LifecycleDecision } from "../calculations/lifecycle.js";
import type { ValidationCheck } from "../calculations/strategyValidation.js";

/**
 * Backtest evidence gate for the Futures Radar: a BUY / SELL is shown only when that same profile + strategy + side
 * made money in the latest full-universe backtest (enough trades, profit factor at or above the bar, recent run).
 * Everything else becomes NO TRADE with the record as the reason. Past results don't promise future profit - this
 * only stops the radar from recommending what has been losing.
 */

export interface EvidenceRecord {
  trades: number;
  totalNet: number;
  profitFactor: number | null;
  winRate: number | null;
  runId: string;
  finishedAt: string;
  period: { from: string; to: string } | null;
  /** Net P&L of each walk-forward period (oldest first). */
  periodNets?: number[];
}

export type EvidenceGate = RadarConfig["evidenceGate"];

const DAY = 86_400_000;
const CACHE_MS = 5 * 60_000;
const rupees = (n: number) => `${n < 0 ? "−" : "+"}₹${Math.abs(Math.round(n)).toLocaleString("en-IN")}`;

/** Pure: whether one strategy + side's record clears the gate, and the reason shown either way. */
export function judgeEvidence(record: EvidenceRecord | null, gate: EvidenceGate, now: number): BacktestEvidence {
  if (!record) {
    return { passed: false, verdict: "NOT_VALIDATED", detail: "Not backtested yet for this profile - run the Futures backtest", trades: 0, totalNet: null, profitFactor: null, winRate: null, runId: null, testedAt: null, period: null, profitablePeriods: null, periods: null };
  }
  const nets = record.periodNets ?? null;
  const profitablePeriods = nets ? nets.filter((n) => n > 0).length : null;
  const base = { trades: record.trades, totalNet: record.totalNet, profitFactor: record.profitFactor, winRate: record.winRate, runId: record.runId, testedAt: record.finishedAt, period: record.period, profitablePeriods, periods: nets ? nets.length : null };
  const pf = record.profitFactor === null ? "n/a" : record.profitFactor.toFixed(2);
  const summary = `${record.trades} trades, ${rupees(record.totalNet)}, profit factor ${pf}`;
  const ageDays = (now - Date.parse(record.finishedAt)) / DAY;
  if (ageDays > gate.maximumAgeDays) return { ...base, passed: false, verdict: "NOT_VALIDATED", detail: `Backtest is ${Math.floor(ageDays)} days old (max ${gate.maximumAgeDays}) - rerun it` };
  if (record.trades === 0) return { ...base, passed: false, verdict: "INSUFFICIENT_TRADES", detail: "No trades in the backtest yet - can't be judged" };
  if (record.trades < gate.minimumTrades) return { ...base, passed: false, verdict: "INSUFFICIENT_TRADES", detail: `Too few backtest trades: ${summary} (needs ${gate.minimumTrades}+)` };
  if (record.totalNet <= 0) return { ...base, passed: false, verdict: "FAILED", detail: `Lost money in backtest: ${summary}` };
  // A profit factor is null only when there were no losing trades.
  if (record.profitFactor !== null && record.profitFactor < gate.minimumProfitFactor) {
    return { ...base, passed: false, verdict: "WATCH", detail: `Barely profitable in backtest: ${summary} (needs profit factor ${gate.minimumProfitFactor}+)` };
  }
  // Consistency: one lucky stretch must not qualify a strategy that lost money the rest of the time.
  if (gate.minimumProfitablePeriods > 0 && (profitablePeriods ?? 0) < gate.minimumProfitablePeriods) {
    const of = nets ? `${profitablePeriods} of ${nets.length}` : "an unknown number of";
    return { ...base, passed: false, verdict: "WATCH", detail: `Not consistent: made money in only ${of} backtest periods (needs ${gate.minimumProfitablePeriods}) - ${summary}` };
  }
  return { ...base, passed: true, verdict: "VALIDATED", detail: `Profitable in backtest: ${summary}${nets ? `, made money in ${profitablePeriods} of ${nets.length} periods` : ""}` };
}

interface RunResults {
  period?: { from: string; to: string };
  byStrategy?: Array<{ strategyId: string; side: Side; metrics: { trades: number; totalNet: number; profitFactor: number | null; winRate: number | null }; folds?: Array<{ totalNet: number }> }>;
}

/** A run counts as evidence only when it covered every contract and strategy (no symbol, segment or strategy filter). */
function isFullUniverse(params: unknown): boolean {
  const p = (params ?? {}) as { symbols?: string[]; strategies?: string[]; segment?: string; from?: string; to?: string };
  return !p.symbols?.length && !p.strategies?.length && !p.segment;
}

const cache = { at: 0, records: new Map<string, EvidenceRecord>() };

export function resetEvidenceCache(): void {
  cache.at = 0;
  cache.records = new Map();
  replayCache.at = 0;
  replayCache.records = new Map();
}

/** Latest finished full-universe run per profile, flattened to `${profile}:${strategyId}:${side}` records. */
export async function loadEvidence(now = Date.now()): Promise<Map<string, EvidenceRecord>> {
  if (now - cache.at < CACHE_MS) return cache.records;
  const records = new Map<string, EvidenceRecord>();
  const runs = await prisma.futuresBacktestRun.findMany({
    where: { status: "DONE" },
    orderBy: { finishedAt: "desc" },
    take: 50,
    select: { id: true, params: true, results: true, finishedAt: true },
  });
  const seen = new Set<string>();
  for (const run of runs) {
    const profile = (run.params as { profile?: Profile } | null)?.profile;
    if (!profile || seen.has(profile) || !isFullUniverse(run.params) || !run.finishedAt) continue;
    seen.add(profile);
    const results = (run.results ?? {}) as RunResults;
    for (const s of results.byStrategy ?? []) {
      records.set(`${profile}:${s.strategyId}:${s.side}`, {
        trades: s.metrics.trades, totalNet: s.metrics.totalNet, profitFactor: s.metrics.profitFactor, winRate: s.metrics.winRate,
        runId: run.id, finishedAt: run.finishedAt.toISOString(), period: results.period ?? null,
        periodNets: s.folds?.map((f) => f.totalNet),
      });
    }
  }
  cache.at = now;
  cache.records = records;
  return records;
}

/** For the radar cycle: a lookup for one profile, or null when the gate is off (signals pass as before). */
export async function evidenceLookup(profile: Profile, gate: EvidenceGate, now = Date.now()): Promise<((strategyId: string, side: Side) => BacktestEvidence) | null> {
  if (!gate.enabled) return null;
  if (gate.source === "REPLAY_VALIDATION") {
    let verdicts: Map<string, ReplayVerdictRecord>;
    try {
      verdicts = await loadReplayVerdicts(now);
    } catch (error) {
      logger.warn({ error }, "Futures replay verdicts unavailable - setups held at WATCH this cycle");
      verdicts = new Map();
    }
    return (strategyId, side) => judgeReplayVerdict(verdicts.get(`${profile}:${strategyId}:${side}`) ?? null, gate, now);
  }
  let records: Map<string, EvidenceRecord>;
  try {
    records = await loadEvidence(now);
  } catch (error) {
    // Can't read the evidence - block rather than recommend unchecked trades.
    logger.warn({ error }, "Futures backtest evidence unavailable - signals blocked this cycle");
    records = new Map();
  }
  return (strategyId, side) => judgeEvidence(records.get(`${profile}:${strategyId}:${side}`) ?? null, gate, now);
}

/** Every strategy + side's verdict per radar profile - for the "what's allowed" panel. */
export async function evidenceSummary(now = Date.now()) {
  const cfg = (await getActive<RadarConfig>(RADAR_CONFIG_KEY)).payload;
  if (cfg.evidenceGate.source === "REPLAY_VALIDATION") {
    const verdicts = await loadReplayVerdicts(now);
    const rows = [...verdicts.entries()]
      .map(([key, record]) => {
        const [profile, strategyId, side] = key.split(":");
        return { profile, strategyId, side, ...judgeReplayVerdict(record, cfg.evidenceGate, now) };
      })
      .filter((r) => cfg.profiles.includes(r.profile as Profile))
      .sort((a, b) => Number(b.passed) - Number(a.passed) || (b.reliabilityScore ?? 0) - (a.reliabilityScore ?? 0));
    return { gate: cfg.evidenceGate, rows };
  }
  const records = await loadEvidence(now);
  const rows = [...records.entries()]
    .map(([key, record]) => {
      const [profile, strategyId, side] = key.split(":");
      return { profile, strategyId, side, ...judgeEvidence(record, cfg.evidenceGate, now) };
    })
    .filter((r) => cfg.profiles.includes(r.profile as Profile) && cfg.enabledStrategies.includes(r.strategyId as never))
    .sort((a, b) => Number(b.passed) - Number(a.passed) || (b.totalNet ?? 0) - (a.totalNet ?? 0));
  return { gate: cfg.evidenceGate, rows };
}

async function waitFor(runId: string): Promise<void> {
  for (;;) {
    await new Promise((ok) => setTimeout(ok, 5_000));
    const run = await getBacktest(runId);
    if (run.status !== "RUNNING" && run.status !== "QUEUED") return;
  }
}

/** Reruns the full-universe backtest for every radar profile so the gate always judges on recent data. */
export async function refreshEvidence(): Promise<void> {
  const cfg = (await getActive<RadarConfig>(RADAR_CONFIG_KEY)).payload;
  if (cfg.evidenceGate.source === "REPLAY_VALIDATION") {
    // Same engine as the radar, every strategy validated on its own; loaded lazily (heavy, research-only module).
    const { runReplay } = await import("../replay/futuresReplay.service.js");
    const result = await runReplay({ profiles: cfg.profiles as Profile[] });
    resetEvidenceCache();
    logger.info({ runId: result.runId, profiles: cfg.profiles }, "Futures validation refreshed (signal replay)");
    // Spec §13: an ACTIVE strategy whose fresh evidence degraded or failed is suspended until re-validated + approved.
    const { applyAutoSuspensions } = await import("./futuresLifecycle.service.js");
    await applyAutoSuspensions().catch((error) => logger.error({ error }, "Futures auto-suspension check failed"));
    return;
  }
  const admin = await prisma.user.findFirst({ where: { role: "ADMIN" }, select: { id: true } });
  if (!admin) throw new Error("No admin user to own the backtest runs");
  for (const profile of cfg.profiles as Profile[]) {
    const run = await startBacktest(admin.id, { profile });
    await waitFor(run.id);
  }
  resetEvidenceCache();
  logger.info({ profiles: cfg.profiles }, "Futures backtest evidence refreshed");
}

/** Daily after the close (default 16:15 IST): only while the radar, backtests and the gate are all on. */
export function startEvidenceWorker(): () => void {
  return startDailyIstJob("futures-backtest-evidence", process.env.FUTURES_EVIDENCE_DAILY_AT ?? "16:15", async () => {
    if (isIndianMarketOpen()) return false;
    if (!(await isEnabled("FUTURES_RADAR_ENABLED")) || !(await isEnabled("FUTURES_BACKTEST_ENABLED"))) return true;
    const cfg = (await getActive<RadarConfig>(RADAR_CONFIG_KEY)).payload;
    if (!cfg.evidenceGate.enabled) return true;
    await refreshEvidence();
    return true;
  });
}

// --- replay-validation evidence (default source) -------------------------------------------------------------------

export interface ReplayVerdictRecord {
  status: string;
  reasons: string[];
  trades: number;
  netPnl: number;
  profitFactor: number | null;
  winRate: number | null;
  expectancyR: number | null;
  reliabilityScore: number | null;
  runId: string;
  finishedAt: string;
  period: { from: string; to: string } | null;
  /** From the run's strategy validation: % reaching Target 1, % stopped before Target 1. */
  t1HitRate?: number | null;
  stopBeforeT1Rate?: number | null;
  outcome?: TradeOutcomeModel | null;
  /** Strict lifecycle (calculations/lifecycle.ts). Set on every live record; when present it alone decides `passed`. */
  lifecycle?: LifecycleDecision;
  /** The strict validation status (validationStateOf) behind the lifecycle. */
  strictStatus?: string | null;
  /** The strict validation record itself (same run) - null when the run has none for this key. */
  strict?: { strategyVersion: number; evidenceStatus: string; checks: ValidationCheck[] } | null;
  /** Evaluated forward trades of the current version, and the version the lifecycle was judged for. */
  forwardTrades?: number;
  strategyVersion?: number;
}

/** Pure: the trade-outcome model from a validation row's metrics / excursion / exits (null without usable trades). */
export function outcomeModelOf(metrics: unknown, excursion: unknown, exits: unknown): TradeOutcomeModel | null {
  const all = ((metrics ?? {}) as { all?: { wins?: number; losses?: number; avgWin?: number; avgLoss?: number; avgRiskRupees?: number } }).all;
  if (!all || !all.avgRiskRupees || all.avgRiskRupees <= 0 || !((all.wins ?? 0) + (all.losses ?? 0))) return null;
  const ex = (excursion ?? {}) as { mfeR?: { median?: number }; maeR?: { median?: number } };
  const xs = (exits ?? {}) as { t1HitRate?: number; t2HitRate?: number };
  return {
    wins: all.wins ?? 0, losses: all.losses ?? 0,
    avgWinR: Math.abs(all.avgWin ?? 0) / all.avgRiskRupees, avgLossR: Math.abs(all.avgLoss ?? 0) / all.avgRiskRupees,
    mfeMedianR: typeof ex.mfeR?.median === "number" ? ex.mfeR.median : null, maeMedianR: typeof ex.maeR?.median === "number" ? ex.maeR.median : null,
    t1HitRate: typeof xs.t1HitRate === "number" ? xs.t1HitRate : null, t2HitRate: typeof xs.t2HitRate === "number" ? xs.t2HitRate : null,
  };
}

const PASSING = new Set(["VALIDATED", "CONDITIONALLY_VALIDATED"]);

/** Pure: a replay verdict as radar evidence. Only VALIDATED / CONDITIONALLY_VALIDATED may make a setup READY. */
/**
 * `opts.allowSummaryVerdict` (default false): without the strict lifecycle attached, the record's summary status is NOT
 * trusted - it accepts CONDITIONALLY_VALIDATED and never checks forward paper trades (Rulebook V2 audit, 2026-12-09:
 * no runtime fallback may let weaker evidence pass). Only the in-sample replay report opts in, and labels the result.
 */
export function judgeReplayVerdict(record: ReplayVerdictRecord | null, gate: EvidenceGate, now: number, opts: { allowSummaryVerdict?: boolean } = {}): BacktestEvidence {
  if (!record) return { passed: false, verdict: "NOT_VALIDATED", lifecycle: "BACKTESTING", paperEligible: false, reliabilityScore: null, detail: "No validation yet for this strategy + direction + profile - run the signal replay", trades: 0, totalNet: null, profitFactor: null, winRate: null, runId: null, testedAt: null, period: null, profitablePeriods: null, periods: null };
  const pf = record.profitFactor === null ? "n/a" : record.profitFactor.toFixed(2);
  const summary = `${record.trades} trades, ${rupees(record.netPnl)}, profit factor ${pf}, reliability ${record.reliabilityScore ?? "n/a"}/100`;
  const base = { trades: record.trades, totalNet: record.netPnl, profitFactor: record.profitFactor, winRate: record.winRate, runId: record.runId, testedAt: record.finishedAt, period: record.period, profitablePeriods: null, periods: null, reliabilityScore: record.reliabilityScore, t1HitRate: record.t1HitRate ?? null, stopBeforeT1Rate: record.stopBeforeT1Rate ?? null, expectancyR: record.expectancyR ?? null, outcome: record.outcome ?? null };
  const ageDays = (now - Date.parse(record.finishedAt)) / DAY;
  const lc = record.lifecycle;
  // Stale evidence can't make anything READY, but a strategy already in forward testing keeps paper trading.
  if (ageDays > gate.maximumAgeDays) return { ...base, passed: false, verdict: "NOT_VALIDATED", lifecycle: lc?.state ?? null, paperEligible: lc?.paperEligible ?? false, detail: `Validation is ${Math.floor(ageDays)} days old (max ${gate.maximumAgeDays}) - rerun the signal replay` };
  if (lc) {
    // Strict path (live radar): READY only for an ACTIVE lifecycle - validated on history AND forward paper trades,
    // and approved when approval is required. FAILED / SUSPENDED read as FAILED so the engine shows AVOID.
    const verdict = lc.state === "FAILED" || lc.state === "SUSPENDED" ? "FAILED" : lc.recommendable ? "VALIDATED" : lc.state;
    return { ...base, passed: lc.recommendable, verdict, lifecycle: lc.state, paperEligible: lc.paperEligible, validationStatus: record.strictStatus ?? null, detail: `${lc.state.replace(/_/g, " ")}: ${lc.reason} - ${summary}` };
  }
  if (!opts.allowSummaryVerdict && PASSING.has(record.status)) return { ...base, passed: false, verdict: "NOT_VALIDATED", paperEligible: false, detail: `No strict validation lifecycle for this verdict (${record.status}) - a summary verdict alone cannot make a setup READY: ${summary}` };
  if (PASSING.has(record.status)) return { ...base, passed: true, verdict: record.status, detail: `${record.status} (summary verdict, in-sample - not strict validation): ${summary}` };
  return { ...base, passed: false, verdict: record.status, detail: `${record.status}: ${summary}${record.reasons.length ? ` - ${record.reasons.slice(0, 2).join("; ")}` : ""}` };
}

const replayCache = { at: 0, records: new Map<string, ReplayVerdictRecord>() };

/** Latest finished replay run's verdicts, keyed `${profile}:${strategyId}:${side}`. */
export interface ReplayRunRow {
  id: string;
  params: unknown;
  summary: unknown;
  finishedAt: Date | null;
}

/**
 * Pure: the verdicts the live gate may trust, keyed `${profile}:${strategyId}:${side}`. For each profile, the newest
 * finished replay that covered EVERY symbol and included that profile. A replay narrowed to some symbols (e.g. a
 * one-stock check) is never evidence for the whole radar: it would hide a universe-wide FAILED behind "too few trades",
 * or let one lucky stock switch signals on for all of them. `runs` must be newest first.
 */
export function replayVerdictsFrom(runs: ReplayRunRow[]): Map<string, ReplayVerdictRecord> {
  const records = new Map<string, ReplayVerdictRecord>();
  const settled = new Set<string>();
  for (const run of runs) {
    const params = (run.params ?? {}) as { symbols?: string[] };
    if (params.symbols?.length || !run.finishedAt) continue;
    const finishedAt = run.finishedAt.toISOString();
    const summary = (run.summary ?? {}) as { verdicts?: Record<string, Partial<ReplayVerdictRecord> & { status: string }> };
    const verdicts = Object.entries(summary.verdicts ?? {});
    const profiles = new Set(verdicts.map(([key]) => key.split(":")[0]));
    for (const [key, v] of verdicts) {
      if (settled.has(key.split(":")[0])) continue;
      records.set(key, {
        status: v.status, reasons: v.reasons ?? [], trades: v.trades ?? 0, netPnl: v.netPnl ?? 0, profitFactor: v.profitFactor ?? null, winRate: v.winRate ?? null,
        expectancyR: v.expectancyR ?? null, reliabilityScore: v.reliabilityScore ?? null, runId: run.id, finishedAt, period: v.period ?? null,
      });
    }
    for (const p of profiles) settled.add(p);
  }
  return records;
}

/** Evaluated forward trades per `${profile}:${strategyId}:${side}:v${version}`, from the configured evidence tracks. */
export async function forwardTradeCounts(tracks: string[]): Promise<Map<string, number>> {
  const rows = await prisma.futuresPrediction.findMany({
    where: { track: { in: tracks }, evaluation: { is: { isFinal: true, lifecycleStatus: "EVALUATED" } } },
    select: { profile: true, strategyId: true, strategyVersion: true, signal: true },
  });
  const out = new Map<string, number>();
  for (const r of rows) {
    const key = `${r.profile}:${r.strategyId}:${r.signal}:v${r.strategyVersion}`;
    out.set(key, (out.get(key) ?? 0) + 1);
  }
  return out;
}

/** Latest administrator / monitor promotion per `${profile}:${strategyId}:${side}:v${version}`. */
export async function latestPromotions(): Promise<Map<string, { toState: string; strategyVersion: number; actor: string; createdAt: string }>> {
  const rows = await prisma.futuresStrategyPromotion.findMany({ orderBy: { createdAt: "desc" }, take: 2000 });
  const out = new Map<string, { toState: string; strategyVersion: number; actor: string; createdAt: string }>();
  for (const r of rows) {
    const key = `${r.profile}:${r.strategyId}:${r.side}:v${r.strategyVersion}`;
    if (!out.has(key)) out.set(key, { toState: r.toState, strategyVersion: r.strategyVersion, actor: r.actor, createdAt: r.createdAt.toISOString() });
  }
  return out;
}

/**
 * Trusted replay verdicts (see replayVerdictsFrom) with the strict lifecycle attached, cached for CACHE_MS. The summary
 * verdict alone is NOT enough to recommend: it accepts CONDITIONALLY_VALIDATED and never looks at forward trades. The
 * live gate decides on the same run's strict validation record (validationStateOf: every historical check, out of
 * sample, forward paper trading), the strategy's current version and the administrator's approval.
 */
export async function loadReplayVerdicts(now = Date.now()): Promise<Map<string, ReplayVerdictRecord>> {
  if (now - replayCache.at < CACHE_MS) return replayCache.records;
  const runs = await prisma.futuresReplayRun.findMany({ where: { status: "DONE" }, orderBy: { finishedAt: "desc" }, take: 50, select: { id: true, params: true, summary: true, finishedAt: true } });
  const records = replayVerdictsFrom(runs);
  const strict = new Map<string, { strategyVersion: number; evidenceStatus: string; status: string; checks: ValidationCheck[] }>();
  // Target-before-stop rates from the same runs' strategy validations (spec: probability-based, not just a score).
  const runIds = [...new Set([...records.values()].map((r) => r.runId))];
  if (runIds.length) {
    const rows = await prisma.futuresStrategyValidation.findMany({ where: { runId: { in: runIds } }, select: { runId: true, profile: true, strategyId: true, strategyVersion: true, side: true, status: true, evidenceStatus: true, checks: true, exits: true, metrics: true, excursion: true } });
    for (const row of rows) {
      const rec = records.get(`${row.profile}:${row.strategyId}:${row.side}`);
      if (!rec || rec.runId !== row.runId) continue;
      const ex = (row.exits ?? {}) as { t1HitRate?: number; stopBeforeT1Rate?: number };
      rec.t1HitRate = typeof ex.t1HitRate === "number" ? ex.t1HitRate : null;
      rec.stopBeforeT1Rate = typeof ex.stopBeforeT1Rate === "number" ? ex.stopBeforeT1Rate : null;
      rec.outcome = outcomeModelOf(row.metrics, row.excursion, row.exits);
      rec.strictStatus = row.status;
      strict.set(`${row.profile}:${row.strategyId}:${row.side}`, { strategyVersion: row.strategyVersion, evidenceStatus: row.evidenceStatus, status: row.status, checks: checksFromJson(row.checks) });
    }
  }
  const cfg = (await getActive<RadarConfig>(RADAR_CONFIG_KEY)).payload;
  const { ALL_STRATEGIES } = await import("../strategies/catalog.js");
  const [forward, promotions] = await Promise.all([forwardTradeCounts(cfg.validation.paperEvidenceTracks ?? ["SIGNAL", "RESEARCH"]), latestPromotions()]);
  for (const [key, rec] of records) {
    const strategyId = key.split(":")[1];
    const version = ALL_STRATEGIES.find((s) => s.id === strategyId)?.version ?? 1;
    const v = strict.get(key) ?? null;
    rec.strict = v ? { strategyVersion: v.strategyVersion, evidenceStatus: v.evidenceStatus, checks: v.checks } : null;
    rec.forwardTrades = forward.get(`${key}:v${version}`) ?? 0;
    rec.strategyVersion = version;
    rec.lifecycle = lifecycleOf({
      enabled: cfg.enabledStrategies.includes(strategyId as never),
      strategyVersion: version,
      validation: v ? { strategyVersion: v.strategyVersion, evidenceStatus: v.evidenceStatus, checks: v.checks } : null,
      forwardTrades: forward.get(`${key}:v${version}`) ?? 0,
      requireApproval: cfg.validation.requireApproval,
      promotion: promotions.get(`${key}:v${version}`) ?? null,
    });
  }
  replayCache.at = now;
  replayCache.records = records;
  return records;
}

/** Spec §6 catalogue: every strategy with its metadata, whether it's enabled, and its validation per profile + side. */
export async function strategyCatalogue(now = Date.now()) {
  const { ALL_STRATEGIES } = await import("../strategies/catalog.js");
  const cfg = (await getActive<RadarConfig>(RADAR_CONFIG_KEY)).payload;
  const verdicts = await loadReplayVerdicts(now).catch(() => new Map<string, ReplayVerdictRecord>());
  return ALL_STRATEGIES.map((s) => ({
    id: s.id, version: s.version, name: s.name, family: s.family, sides: s.sides, profiles: s.profiles, holdingPeriod: s.holdingPeriod,
    enabled: cfg.enabledStrategies.includes(s.id as never), meta: s.meta ?? null,
    validation: s.profiles.flatMap((profile) => s.sides.map((side) => {
      const v = verdicts.get(`${profile}:${s.id}:${side}`) ?? null;
      return { profile, side, status: v?.status ?? "NOT_VALIDATED", trades: v?.trades ?? 0, netPnl: v?.netPnl ?? null, profitFactor: v?.profitFactor ?? null, reliabilityScore: v?.reliabilityScore ?? null, reasons: v?.reasons ?? [], validatedAt: v?.finishedAt ?? null };
    })),
  }));
}
