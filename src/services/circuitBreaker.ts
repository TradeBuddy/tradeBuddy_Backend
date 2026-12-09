/**
 * Circuit breakers and the strategy recovery lifecycle (V2.3 AP-07 / AP-08; added 2026-12-09). Pure - no I/O.
 *
 * Scopes (AP-07 "Separate"): ACCOUNT (one user), STRATEGY (one strategy version, across users), INSTRUMENT (one
 * underlying) and GLOBAL (everything). A trip only ever BLOCKS NEW ENTRIES of the scope it covers: open positions keep
 * their stops, targets and time exits, and exit management continues (AP-07 steps 1-3). The caller records the reason
 * and notifies (steps 4-5).
 *
 * The numerical thresholds in DEFAULT_BREAKER_LIMITS are OPERATIONAL SAFETY ASSUMPTIONS, not researched optimal
 * trading rules (AP-07: "Do not treat arbitrary consecutive-loss counts as proven optimal trading rules"). Their
 * research status is RESEARCH_PENDING; every value is configurable.
 *
 * Lifecycle (AP-08): ACTIVE -> DEGRADED -> SUSPENDED -> SHADOW_TESTING -> RECOVERY_REVIEW -> APPROVED_FOR_REACTIVATION
 * -> ACTIVE. The system may only move a strategy to a STRICTER state. Leaving SUSPENDED needs pre-registered recovery
 * criteria met on fresh evidence collected after registration, and an administrator approving the exact version.
 * Nothing reactivates automatically - not after one profitable trade, not after one profitable day.
 */

export type BreakerScope = "ACCOUNT" | "STRATEGY" | "INSTRUMENT" | "GLOBAL";
export type BreakerSeverity = "DEGRADE" | "SUSPEND";
export type LifecycleState = "ACTIVE" | "DEGRADED" | "SUSPENDED" | "SHADOW_TESTING" | "RECOVERY_REVIEW" | "APPROVED_FOR_REACTIVATION";

export const LIFECYCLE_STATES: readonly LifecycleState[] = ["ACTIVE", "DEGRADED", "SUSPENDED", "SHADOW_TESTING", "RECOVERY_REVIEW", "APPROVED_FOR_REACTIVATION"];

export const BREAKER_RULES = [
  "DAILY_LOSS",
  "WEEKLY_LOSS",
  "MONTHLY_LOSS",
  "CONSECUTIVE_LOSSES",
  "MAX_DRAWDOWN",
  "ROLLING_EXPECTANCY",
  "ABNORMAL_EXECUTION_COST",
  "DATA_QUALITY_FAILURE",
  "BROKER_CONNECTION_FAILURE",
  "EXCESSIVE_EXPOSURE",
  "EMERGENCY_STOP",
] as const;
export type BreakerRule = (typeof BREAKER_RULES)[number];

export interface BreakerLimits {
  /** Loss limits as % of account capital (ACCOUNT scope). */
  dailyLossPct: number;
  weeklyLossPct: number;
  monthlyLossPct: number;
  /** STRATEGY scope: this many losses in a row degrades, `consecutiveLossSuspend` suspends. */
  consecutiveLossDegrade: number;
  consecutiveLossSuspend: number;
  /** STRATEGY scope: peak-to-trough of the strategy's cumulative net P&L, % of the reference capital. */
  maxDrawdownPct: number;
  /** STRATEGY scope: mean net P&L of the last `rollingWindow` trades below 0 degrades (needs a full window). */
  rollingWindow: number;
  /** STRATEGY scope: realised costs above this multiple of the estimate on the last `costWindow` trades degrades. */
  abnormalCostMultiple: number;
  costWindow: number;
  /** INSTRUMENT scope: losses in a row on one underlying (any strategy) restricts it for the day. */
  instrumentConsecutiveLosses: number;
}

/** Operational safety assumptions - research status RESEARCH_PENDING (see file header). */
export const DEFAULT_BREAKER_LIMITS: Readonly<BreakerLimits> = Object.freeze({
  dailyLossPct: 2,
  weeklyLossPct: 4,
  monthlyLossPct: 8,
  consecutiveLossDegrade: 3,
  consecutiveLossSuspend: 5,
  maxDrawdownPct: 6,
  rollingWindow: 20,
  abnormalCostMultiple: 2,
  costWindow: 5,
  instrumentConsecutiveLosses: 3,
});

export const BREAKER_THRESHOLD_STATUS = "RESEARCH_PENDING" as const;

export interface BreakerTrade {
  strategy: string;
  symbol: string;
  /** Epoch ms the trade closed. */
  closedAt: number;
  /** Net of charges. */
  netPnl: number;
  /** Costs estimated at entry / realised at exit, when known (ABNORMAL_EXECUTION_COST). */
  estimatedCost?: number | null;
  actualCost?: number | null;
}

export interface BreakerTrip {
  scope: BreakerScope;
  /** User id, strategy key, underlying symbol, or "ALL". */
  key: string;
  rule: BreakerRule;
  severity: BreakerSeverity;
  detail: string;
}

export interface BreakerInput {
  now: number;
  /** User id for the ACCOUNT scope. */
  accountKey: string;
  /** Account capital; null/0 = the % loss limits fall back to `fallbackCapital`. */
  capital: number | null | undefined;
  fallbackCapital: number;
  /** The account's closed trades (any strategy) - ACCOUNT and INSTRUMENT scopes. */
  accountTrades: BreakerTrade[];
  /** Net P&L of the account's open positions now (mark-to-market). */
  openNet: number;
  /**
   * Closed trades per strategy key since its last reactivation - STRATEGY scope. Pass ONE outcome per signal
   * (signalOutcomes): several accounts taking the same signal are one strategy decision, not several.
   */
  strategyTrades: Record<string, BreakerTrade[]>;
  /** Capital the STRATEGY drawdown limit is measured against (fixed per strategy, not the evaluating user's). */
  strategyReferenceCapital?: number;
  /** Underlyings whose market data failed its quality checks now - INSTRUMENT scope. */
  dataQualityFailures?: string[];
  /** Live market-data feed health; false = GLOBAL suspension of new entries. */
  feedHealthy?: boolean;
  /** Broker connection health where real orders are involved; false = ACCOUNT suspension. Undefined = not applicable. */
  brokerConnected?: boolean;
  /** Portfolio exposure breaches already computed by portfolioRisk (exposureBreaches) - ACCOUNT scope. */
  exposureBreaches?: string[];
  /** Administrator emergency stop. */
  emergencyStop?: boolean;
  limits?: Partial<BreakerLimits>;
}

const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 86_400_000;

/** Start (epoch ms) of the IST day / ISO week (Monday) / calendar month containing `now`. Pure. */
export function istPeriodStart(now: number, period: "DAY" | "WEEK" | "MONTH"): number {
  const ist = new Date(now + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth();
  const d = ist.getUTCDate();
  if (period === "MONTH") return Date.UTC(y, m, 1) - IST_OFFSET_MS;
  const dayStart = Date.UTC(y, m, d) - IST_OFFSET_MS;
  if (period === "DAY") return dayStart;
  const weekday = (ist.getUTCDay() + 6) % 7; // Monday = 0
  return dayStart - weekday * DAY_MS;
}

/** Losses in a row at the end of a chronologically sorted list (a zero or positive result ends the run). Pure. */
export function trailingLosses(trades: BreakerTrade[]): number {
  let n = 0;
  for (let i = trades.length - 1; i >= 0 && trades[i].netPnl < 0; i--) n++;
  return n;
}

/** Peak-to-trough drop of the cumulative net P&L (a positive number; 0 = no drawdown). Pure. */
export function maxDrawdown(trades: BreakerTrade[]): number {
  let equity = 0;
  let peak = 0;
  let worst = 0;
  for (const t of trades) {
    equity += t.netPnl;
    peak = Math.max(peak, equity);
    worst = Math.max(worst, peak - equity);
  }
  return worst;
}

const byClose = (a: BreakerTrade, b: BreakerTrade) => a.closedAt - b.closedAt;
const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
const rs = (x: number) => `Rs ${Math.round(x).toLocaleString("en-IN")}`;

/** Every breaker that is tripped now. Empty = nothing blocks. Pure. */
export function evaluateCircuitBreakers(input: BreakerInput): BreakerTrip[] {
  const L: BreakerLimits = { ...DEFAULT_BREAKER_LIMITS, ...(input.limits ?? {}) };
  const trips: BreakerTrip[] = [];
  const capital = input.capital && input.capital > 0 ? input.capital : input.fallbackCapital;

  if (input.emergencyStop) trips.push({ scope: "GLOBAL", key: "ALL", rule: "EMERGENCY_STOP", severity: "SUSPEND", detail: "Administrator emergency stop is on" });
  if (input.feedHealthy === false) trips.push({ scope: "GLOBAL", key: "ALL", rule: "DATA_QUALITY_FAILURE", severity: "SUSPEND", detail: "Live market-data feed is unhealthy" });

  // ACCOUNT: realised loss in the day / week / month (open mark-to-market counts toward the day).
  const account = [...input.accountTrades].sort(byClose);
  const periods: Array<[BreakerRule, "DAY" | "WEEK" | "MONTH", number, boolean]> = [
    ["DAILY_LOSS", "DAY", L.dailyLossPct, true],
    ["WEEKLY_LOSS", "WEEK", L.weeklyLossPct, true],
    ["MONTHLY_LOSS", "MONTH", L.monthlyLossPct, true],
  ];
  for (const [rule, period, pct, includeOpen] of periods) {
    const since = istPeriodStart(input.now, period);
    const net = sum(account.filter((t) => t.closedAt >= since).map((t) => t.netPnl)) + (includeOpen ? input.openNet : 0);
    const limit = (capital * pct) / 100;
    if (net <= -limit) trips.push({ scope: "ACCOUNT", key: input.accountKey, rule, severity: "SUSPEND", detail: `${period.toLowerCase()} net ${rs(net)} breaches the ${pct}% limit (${rs(-limit)})` });
  }
  if (input.brokerConnected === false) trips.push({ scope: "ACCOUNT", key: input.accountKey, rule: "BROKER_CONNECTION_FAILURE", severity: "SUSPEND", detail: "Broker connection unavailable" });
  for (const breach of input.exposureBreaches ?? []) trips.push({ scope: "ACCOUNT", key: input.accountKey, rule: "EXCESSIVE_EXPOSURE", severity: "SUSPEND", detail: breach });

  // INSTRUMENT: data failures now, and losses in a row today on one underlying.
  for (const symbol of input.dataQualityFailures ?? []) trips.push({ scope: "INSTRUMENT", key: symbol.toUpperCase(), rule: "DATA_QUALITY_FAILURE", severity: "SUSPEND", detail: `${symbol} market data failed its quality checks` });
  const dayStart = istPeriodStart(input.now, "DAY");
  const bySymbol = new Map<string, BreakerTrade[]>();
  for (const t of account.filter((t) => t.closedAt >= dayStart)) bySymbol.set(t.symbol.toUpperCase(), [...(bySymbol.get(t.symbol.toUpperCase()) ?? []), t]);
  for (const [symbol, trades] of bySymbol) {
    const run = trailingLosses(trades);
    if (run >= L.instrumentConsecutiveLosses) trips.push({ scope: "INSTRUMENT", key: symbol, rule: "CONSECUTIVE_LOSSES", severity: "SUSPEND", detail: `${run} losses in a row on ${symbol} today` });
  }

  // STRATEGY: consecutive losses, drawdown, rolling expectancy and execution costs since the last reactivation.
  for (const [key, raw] of Object.entries(input.strategyTrades)) {
    const trades = [...raw].sort(byClose);
    const run = trailingLosses(trades);
    if (run >= L.consecutiveLossSuspend) trips.push({ scope: "STRATEGY", key, rule: "CONSECUTIVE_LOSSES", severity: "SUSPEND", detail: `${run} losses in a row` });
    else if (run >= L.consecutiveLossDegrade) trips.push({ scope: "STRATEGY", key, rule: "CONSECUTIVE_LOSSES", severity: "DEGRADE", detail: `${run} losses in a row` });
    const dd = maxDrawdown(trades);
    const ddLimit = ((input.strategyReferenceCapital ?? capital) * L.maxDrawdownPct) / 100;
    if (dd >= ddLimit) trips.push({ scope: "STRATEGY", key, rule: "MAX_DRAWDOWN", severity: "SUSPEND", detail: `drawdown ${rs(dd)} reached the ${L.maxDrawdownPct}% limit (${rs(ddLimit)})` });
    if (trades.length >= L.rollingWindow) {
      const window = trades.slice(-L.rollingWindow);
      const expectancy = sum(window.map((t) => t.netPnl)) / window.length;
      if (expectancy < 0) trips.push({ scope: "STRATEGY", key, rule: "ROLLING_EXPECTANCY", severity: "DEGRADE", detail: `last ${L.rollingWindow} trades average ${rs(expectancy)} net` });
    }
    const costed = trades.filter((t) => t.estimatedCost != null && t.actualCost != null && (t.estimatedCost as number) > 0).slice(-L.costWindow);
    if (costed.length >= L.costWindow) {
      const ratio = sum(costed.map((t) => t.actualCost as number)) / sum(costed.map((t) => t.estimatedCost as number));
      if (ratio > L.abnormalCostMultiple) trips.push({ scope: "STRATEGY", key, rule: "ABNORMAL_EXECUTION_COST", severity: "DEGRADE", detail: `realised costs ${ratio.toFixed(2)}x the estimate over ${costed.length} trades` });
    }
  }
  return trips;
}

/**
 * Collapse many accounts' trades of the same signal into one strategy outcome: trades of one strategy and underlying
 * opened within `bucketMs` of each other are one signal; its outcome is the MEDIAN net and the latest close. Pure.
 */
export function signalOutcomes(trades: Array<BreakerTrade & { openedAt: number }>, bucketMs = 15 * 60_000): BreakerTrade[] {
  const groups = new Map<string, Array<BreakerTrade & { openedAt: number }>>();
  for (const t of trades) {
    const key = `${t.strategy}|${t.symbol.toUpperCase()}|${Math.floor(t.openedAt / bucketMs)}`;
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  return [...groups.values()].map((g) => {
    const nets = g.map((t) => t.netPnl).sort((a, b) => a - b);
    const mid = Math.floor(nets.length / 2);
    const median = nets.length % 2 ? nets[mid] : (nets[mid - 1] + nets[mid]) / 2;
    const ests = g.map((t) => t.estimatedCost).filter((x): x is number => x != null);
    const acts = g.map((t) => t.actualCost).filter((x): x is number => x != null);
    return { strategy: g[0].strategy, symbol: g[0].symbol, closedAt: Math.max(...g.map((t) => t.closedAt)), netPnl: median, estimatedCost: ests.length ? ests.reduce((s, x) => s + x, 0) / ests.length : null, actualCost: acts.length ? acts.reduce((s, x) => s + x, 0) / acts.length : null };
  }).sort(byClose);
}

export interface EntryDecision {
  allowed: boolean;
  /** Effective lifecycle of the strategy for this entry (stored state tightened by today's trips). */
  state: LifecycleState;
  reasons: string[];
  /** DEGRADED: the caller must use the minimum size (1 lot). */
  minimumSizeOnly: boolean;
}

/** States in which new entries are allowed. APPROVED_FOR_REACTIVATION needs the explicit reactivation to ACTIVE. */
export const ENTRY_STATES: ReadonlySet<LifecycleState> = new Set(["ACTIVE", "DEGRADED"]);
/** States in which a strategy takes no user entries but keeps collecting SHADOW_PAPER evidence (shadowTrack.service). */
export const SHADOW_STATES: ReadonlySet<LifecycleState> = new Set(["SUSPENDED", "SHADOW_TESTING", "RECOVERY_REVIEW", "APPROVED_FOR_REACTIVATION"]);

const STRICTNESS: Record<LifecycleState, number> = { ACTIVE: 0, APPROVED_FOR_REACTIVATION: 1, DEGRADED: 2, RECOVERY_REVIEW: 3, SHADOW_TESTING: 4, SUSPENDED: 5 };

/** The stricter of two lifecycle states for entry purposes. Pure. */
export function stricterState(a: LifecycleState, b: LifecycleState): LifecycleState {
  return STRICTNESS[a] >= STRICTNESS[b] ? a : b;
}

/**
 * May this account open a new entry of `strategyKey` on `symbol` now? Combines the stored strategy lifecycle with the
 * trips in every scope that covers the entry. Never closes or touches open positions. Pure.
 */
export function entryDecision(trips: BreakerTrip[], stored: LifecycleState | null | undefined, entry: { accountKey: string; strategyKey: string; symbol: string }): EntryDecision {
  const applicable = trips.filter((t) =>
    t.scope === "GLOBAL" ||
    (t.scope === "ACCOUNT" && t.key === entry.accountKey) ||
    (t.scope === "INSTRUMENT" && t.key === entry.symbol.toUpperCase()) ||
    (t.scope === "STRATEGY" && t.key === entry.strategyKey));
  let state: LifecycleState = stored ?? "ACTIVE";
  const reasons: string[] = [];
  if (stored && !ENTRY_STATES.has(stored)) reasons.push(`strategy lifecycle is ${stored}`);
  for (const trip of applicable) {
    if (trip.scope === "STRATEGY") state = stricterState(state, trip.severity === "SUSPEND" ? "SUSPENDED" : "DEGRADED");
    if (trip.severity === "SUSPEND" || trip.scope === "STRATEGY") reasons.push(`${trip.scope} ${trip.rule}: ${trip.detail}`);
  }
  const blockedByScope = applicable.some((t) => t.severity === "SUSPEND");
  const allowed = ENTRY_STATES.has(state) && !blockedByScope;
  return { allowed, state, reasons, minimumSizeOnly: state === "DEGRADED" };
}

// ---------------------------------------------------------------------------------------------------------------
// Recovery lifecycle (AP-08)
// ---------------------------------------------------------------------------------------------------------------

export type LifecycleEvent =
  | { kind: "DEGRADE"; actor: string }
  | { kind: "SUSPEND"; actor: string }
  | { kind: "START_SHADOW"; actor: string }
  | { kind: "SUBMIT_REVIEW"; actor: string; recovery: RecoveryAssessment }
  | { kind: "APPROVE"; actor: string; approvedVersion: string; strategyVersion: string }
  | { kind: "REJECT"; actor: string }
  | { kind: "REACTIVATE"; actor: string; approvedVersion: string; strategyVersion: string };

const SYSTEM_ACTORS = new Set(["system", "monitor", "circuit-breaker"]);

/**
 * The next state for an event, or an error. Rules: anyone may move to a stricter state (DEGRADE / SUSPEND); the system
 * can start shadow testing after a suspension; review needs a passing recovery assessment; approval and reactivation
 * need a human actor naming the exact strategy version that was assessed. Pure.
 */
export function nextLifecycleState(from: LifecycleState, event: LifecycleEvent): { to: LifecycleState } | { error: string } {
  const human = !SYSTEM_ACTORS.has(event.actor);
  switch (event.kind) {
    case "DEGRADE":
      return from === "ACTIVE" || from === "APPROVED_FOR_REACTIVATION" ? { to: "DEGRADED" } : from === "DEGRADED" ? { to: "DEGRADED" } : { error: `${from} is already stricter than DEGRADED` };
    case "SUSPEND":
      return { to: "SUSPENDED" };
    case "START_SHADOW":
      return from === "SUSPENDED" ? { to: "SHADOW_TESTING" } : { error: "Shadow testing starts only from SUSPENDED" };
    case "SUBMIT_REVIEW":
      if (from !== "SHADOW_TESTING") return { error: "Recovery review starts only from SHADOW_TESTING" };
      return event.recovery.eligible ? { to: "RECOVERY_REVIEW" } : { error: `Recovery criteria not met: ${event.recovery.failures.join("; ")}` };
    case "APPROVE":
      if (from !== "RECOVERY_REVIEW") return { error: "Approval is possible only from RECOVERY_REVIEW" };
      if (!human) return { error: "Approval needs an administrator, not an automated actor" };
      if (event.approvedVersion !== event.strategyVersion) return { error: `Approval names version ${event.approvedVersion}, the strategy is version ${event.strategyVersion}` };
      return { to: "APPROVED_FOR_REACTIVATION" };
    case "REJECT":
      return from === "RECOVERY_REVIEW" ? { to: "SUSPENDED" } : { error: "Only a strategy under recovery review can be rejected" };
    case "REACTIVATE":
      if (from !== "APPROVED_FOR_REACTIVATION") return { error: "Reactivation needs APPROVED_FOR_REACTIVATION first" };
      if (!human) return { error: "Reactivation needs an administrator, not an automated actor" };
      if (event.approvedVersion !== event.strategyVersion) return { error: "The running strategy version differs from the approved one" };
      return { to: "ACTIVE" };
  }
}

/**
 * Recovery criteria, fixed BEFORE recovery evidence is collected (AP-08). `registeredAt` is when they were fixed: only
 * trades that both opened and closed after it count, so evidence seen before the rules were written cannot be reused.
 * Values are operational defaults with research status RESEARCH_PENDING.
 */
export interface RecoveryCriteria {
  registeredAt: number;
  strategyVersion: string;
  minTrades: number;
  minDistinctSessions: number;
  minNetExpectancy: number;
  minProfitFactor: number;
  /** Max drawdown as a multiple of the average losing trade. */
  maxDrawdownLosses: number;
  /** Realised / estimated costs must stay at or below this multiple. */
  maxCostRatio: number;
  /** Minimum share of trades whose data was complete and fresh. */
  minDataReliability: number;
  /** Current market regime must be one the strategy was designed for. */
  requireSuitableRegime: boolean;
}

export const DEFAULT_RECOVERY_CRITERIA: Omit<RecoveryCriteria, "registeredAt" | "strategyVersion"> = Object.freeze({
  minTrades: 30,
  minDistinctSessions: 10,
  minNetExpectancy: 0,
  minProfitFactor: 1.2,
  maxDrawdownLosses: 5,
  maxCostRatio: 1.5,
  minDataReliability: 0.95,
  requireSuitableRegime: true,
});

export interface RecoveryTrade {
  openedAt: number;
  closedAt: number;
  netPnl: number;
  strategyVersion: string;
  /** PAPER (shadow or user paper) only - backtests and theoretical prices never count toward recovery. */
  evidenceType: string;
  estimatedCost?: number | null;
  actualCost?: number | null;
  dataComplete?: boolean;
}

export interface RecoveryAssessment {
  eligible: boolean;
  failures: string[];
  metrics: { trades: number; sessions: number; netExpectancy: number | null; profitFactor: number | null; maxDrawdown: number; costRatio: number | null; dataReliability: number | null };
}

const RECOVERY_EVIDENCE_TYPES = new Set(["SHADOW_PAPER", "USER_PAPER", "BROKER_EXECUTION"]);

/** Assess fresh paper evidence against pre-registered criteria. Pure. */
export function assessRecovery(trades: RecoveryTrade[], criteria: RecoveryCriteria, ctx: { regimeSuitable: boolean | null }): RecoveryAssessment {
  const fresh = trades.filter((t) => t.openedAt >= criteria.registeredAt && t.closedAt >= criteria.registeredAt && t.strategyVersion === criteria.strategyVersion && RECOVERY_EVIDENCE_TYPES.has(t.evidenceType));
  const failures: string[] = [];
  const sessions = new Set(fresh.map((t) => new Date(t.closedAt + IST_OFFSET_MS).toISOString().slice(0, 10))).size;
  const wins = fresh.filter((t) => t.netPnl > 0).map((t) => t.netPnl);
  const losses = fresh.filter((t) => t.netPnl < 0).map((t) => -t.netPnl);
  const netExpectancy = fresh.length ? sum(fresh.map((t) => t.netPnl)) / fresh.length : null;
  const profitFactor = losses.length ? sum(wins) / sum(losses) : wins.length ? Number.POSITIVE_INFINITY : null;
  const dd = maxDrawdown(fresh.map((t) => ({ strategy: "", symbol: "", closedAt: t.closedAt, netPnl: t.netPnl })).sort(byClose));
  const avgLoss = losses.length ? sum(losses) / losses.length : null;
  const costed = fresh.filter((t) => t.estimatedCost != null && t.actualCost != null && (t.estimatedCost as number) > 0);
  const costRatio = costed.length ? sum(costed.map((t) => t.actualCost as number)) / sum(costed.map((t) => t.estimatedCost as number)) : null;
  const known = fresh.filter((t) => t.dataComplete !== undefined);
  const dataReliability = known.length ? known.filter((t) => t.dataComplete).length / known.length : null;

  if (fresh.length < criteria.minTrades) failures.push(`${fresh.length} fresh paper trades, need ${criteria.minTrades}`);
  if (sessions < criteria.minDistinctSessions) failures.push(`${sessions} sessions, need ${criteria.minDistinctSessions}`);
  if (netExpectancy === null || netExpectancy <= criteria.minNetExpectancy) failures.push(`net expectancy ${netExpectancy === null ? "unknown" : rs(netExpectancy)} is not above ${rs(criteria.minNetExpectancy)}`);
  if (profitFactor === null || profitFactor < criteria.minProfitFactor) failures.push(`profit factor ${profitFactor === null ? "unknown" : profitFactor.toFixed(2)} below ${criteria.minProfitFactor}`);
  if (avgLoss !== null && dd > criteria.maxDrawdownLosses * avgLoss) failures.push(`drawdown ${rs(dd)} exceeds ${criteria.maxDrawdownLosses} average losses`);
  if (costRatio === null) failures.push("execution quality unknown (no realised vs estimated costs)");
  else if (costRatio > criteria.maxCostRatio) failures.push(`realised costs ${costRatio.toFixed(2)}x the estimate`);
  if (dataReliability === null || dataReliability < criteria.minDataReliability) failures.push(`data reliability ${dataReliability === null ? "unknown" : `${Math.round(dataReliability * 100)}%`} below ${Math.round(criteria.minDataReliability * 100)}%`);
  if (criteria.requireSuitableRegime && ctx.regimeSuitable !== true) failures.push("current market regime not confirmed suitable");

  return { eligible: failures.length === 0, failures, metrics: { trades: fresh.length, sessions, netExpectancy, profitFactor, maxDrawdown: dd, costRatio, dataReliability } };
}
