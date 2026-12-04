/**
 * Strategy intelligence (pure, no I/O): directional bias, the §13 performance formulas, the transparent reliability
 * breakdown, the strategy validation state machine, hierarchical cohorts, measured failure analysis, MFE / MAE and exit
 * analysis, break-even win rate and degradation monitoring.
 *
 * Every number is computed from the trades passed in. Nothing is estimated for missing inputs: a metric that can't be
 * calculated is null (never a misleading 0) and a reliability component without data is marked unavailable.
 */

// --- directional bias (§4) ----------------------------------------------------------------------------------------------

export type Bias = "STRONG_BULLISH" | "BULLISH" | "NEUTRAL" | "BEARISH" | "STRONG_BEARISH";
export interface BiasConfig { neutralBand: number; strongDifference: number; version: string }
export interface BiasRead { difference: number; bias: Bias; label: string; explanation: string; version: string }

/**
 * Directional difference = BUY score − SELL score. Inside ±neutralBand (inclusive) = NEUTRAL, so equal scores are always
 * NEUTRAL. A bias is a description of the scores - never an actionable signal on its own.
 */
export function directionalBias(buy: number, sell: number, cfg: BiasConfig): BiasRead {
  const difference = Math.round((buy - sell) * 10) / 10;
  const abs = Math.abs(difference);
  const bias: Bias = abs <= cfg.neutralBand ? "NEUTRAL" : difference >= cfg.strongDifference ? "STRONG_BULLISH" : difference <= -cfg.strongDifference ? "STRONG_BEARISH" : difference > 0 ? "BULLISH" : "BEARISH";
  const label = { STRONG_BULLISH: "Strong bullish lean", BULLISH: "Bullish lean", NEUTRAL: "Neutral", BEARISH: "Bearish lean", STRONG_BEARISH: "Strong bearish lean" }[bias];
  const explanation = bias === "NEUTRAL"
    ? `BUY ${buy.toFixed(1)} − SELL ${sell.toFixed(1)} = ${difference >= 0 ? "+" : ""}${difference.toFixed(1)}, within ±${cfg.neutralBand}: no directional lean`
    : `BUY ${buy.toFixed(1)} − SELL ${sell.toFixed(1)} = ${difference >= 0 ? "+" : ""}${difference.toFixed(1)} (${abs >= cfg.strongDifference ? `≥ ${cfg.strongDifference}: strong` : `beyond ±${cfg.neutralBand}`}) - a description of the scores, not a signal`;
  return { difference, bias, label, explanation, version: cfg.version };
}

// --- trades and metrics (§13) -------------------------------------------------------------------------------------------

export interface EvalTrade {
  instrument: string;
  side: "BUY" | "SELL";
  entryTime: number;
  exitTime: number;
  grossPnl: number;
  charges: number;
  netPnl: number;
  /** Net P&L ÷ initial risk in rupees (risk per unit × quantity). */
  netR: number;
  riskRupees: number;
  /** VALID = clean priced exit; AMBIGUOUS = stop and target in the same bar (priced at the stop); UNAVAILABLE = no data. */
  outcome: "VALID" | "AMBIGUOUS" | "UNAVAILABLE";
  exitReason: string;
  mfeR: number;
  maeR: number;
  holdingBars: number;
  /** Bars from the fill to the event (null = never happened during the trade). */
  barsToMfe?: number | null;
  barsToMae?: number | null;
  barsToT1?: number | null;
  barsToT2?: number | null;
  barsToT3?: number | null;
  barsToStop?: number | null;
  /** Counterfactual research only (never part of the trade's own MFE / MAE): after a stop-out, did price later reach T1
   *  within the strategy's holding window? null = not measured / not a stop-out. */
  postStopReachedT1?: boolean | null;
  stopAtrMultiple?: number | null;
  gapThroughStop?: boolean;
  /** Cohort dimensions (regime, sector, ADX range, ...). */
  tags: Record<string, string>;
}

export interface StrategyMetrics {
  issued: number | null;
  triggered: number;
  entryTriggerRate: number | null;
  validTrades: number;
  ambiguous: number;
  unavailable: number;
  wins: number;
  losses: number;
  breakeven: number;
  winRate: number | null;
  grossPnl: number;
  charges: number;
  netPnl: number;
  netExpectancy: number | null;
  avgNetR: number | null;
  profitFactor: number | null;
  /** True when there were no losing trades - profit factor is undefined, not infinite or zero. */
  profitFactorUndefined: boolean;
  maxDrawdown: number;
  maxDrawdownR: number;
  maxConsecutiveLosses: number;
  avgWin: number | null;
  avgLoss: number | null;
  breakEvenWinRate: number | null;
  winRateEdge: number | null;
  /** Charges as % of gross profit of winning trades (cost drag). */
  costDragPct: number | null;
  grossPositiveNetNegative: number;
  avgRiskRupees: number | null;
  firstEntry: number | null;
  lastExit: number | null;
  /** How ambiguous same-bar outcomes were treated. */
  ambiguousPolicy: "AS_STOP" | "EXCLUDED";
  drawdownMethod: string;
}

const r1 = (x: number) => Math.round(x * 10) / 10;
const r2 = (x: number) => Math.round(x * 100) / 100;
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const pctOf = (a: number, b: number) => (b > 0 ? r1((100 * a) / b) : null);
const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);

/**
 * Spec §13 formulas over valid evaluated trades. `ambiguous: "AS_STOP"` (the default and what the validation gate uses)
 * keeps same-bar stop+target trades priced at the stop - the conservative reading; "EXCLUDED" drops them from the
 * win / loss figures and reports them separately. Unavailable outcomes are always excluded and counted.
 * Drawdown = peak-to-trough of the cumulative net P&L of independent 1-signal trades ordered by exit time (not a
 * capital-constrained portfolio).
 */
export function metricsOf(trades: EvalTrade[], opts: { ambiguous?: "AS_STOP" | "EXCLUDED"; issued?: number | null } = {}): StrategyMetrics {
  const policy = opts.ambiguous ?? "AS_STOP";
  const ambiguous = trades.filter((t) => t.outcome === "AMBIGUOUS");
  const unavailable = trades.filter((t) => t.outcome === "UNAVAILABLE");
  const valid = trades.filter((t) => t.outcome === "VALID" || (policy === "AS_STOP" && t.outcome === "AMBIGUOUS"));
  const wins = valid.filter((t) => t.netPnl > 0);
  const losses = valid.filter((t) => t.netPnl < 0);
  const sumPos = wins.reduce((s, t) => s + t.netPnl, 0);
  const sumNeg = Math.abs(losses.reduce((s, t) => s + t.netPnl, 0));
  const n = valid.length;
  const netPnl = valid.reduce((s, t) => s + t.netPnl, 0);
  let cum = 0, peak = 0, dd = 0, cumR = 0, peakR = 0, ddR = 0, streak = 0, maxStreak = 0;
  for (const t of [...valid].sort((a, b) => a.exitTime - b.exitTime || a.entryTime - b.entryTime)) {
    cum += t.netPnl; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum);
    cumR += t.netR; peakR = Math.max(peakR, cumR); ddR = Math.max(ddR, peakR - cumR);
    streak = t.netPnl < 0 ? streak + 1 : 0; maxStreak = Math.max(maxStreak, streak);
  }
  const avgWin = wins.length ? sumPos / wins.length : null;
  const avgLoss = losses.length ? sumNeg / losses.length : null;
  const breakEvenWinRate = avgWin !== null && avgLoss !== null && avgWin + avgLoss > 0 ? r1((100 * avgLoss) / (avgWin + avgLoss)) : null;
  const winRate = pctOf(wins.length, n);
  const grossWinners = valid.filter((t) => t.grossPnl > 0);
  const grossProfit = grossWinners.reduce((s, t) => s + t.grossPnl, 0);
  return {
    issued: opts.issued ?? null, triggered: trades.length, entryTriggerRate: opts.issued ? pctOf(trades.length, opts.issued) : null,
    validTrades: n, ambiguous: ambiguous.length, unavailable: unavailable.length,
    wins: wins.length, losses: losses.length, breakeven: n - wins.length - losses.length, winRate,
    grossPnl: Math.round(valid.reduce((s, t) => s + t.grossPnl, 0)), charges: Math.round(valid.reduce((s, t) => s + t.charges, 0)), netPnl: Math.round(netPnl),
    netExpectancy: n ? Math.round(netPnl / n) : null, avgNetR: n ? r3(valid.reduce((s, t) => s + t.netR, 0) / n) : null,
    profitFactor: sumNeg > 0 ? r2(sumPos / sumNeg) : null, profitFactorUndefined: n > 0 && sumNeg === 0,
    maxDrawdown: Math.round(dd), maxDrawdownR: r2(ddR), maxConsecutiveLosses: maxStreak,
    avgWin: avgWin === null ? null : Math.round(avgWin), avgLoss: avgLoss === null ? null : Math.round(avgLoss),
    breakEvenWinRate, winRateEdge: breakEvenWinRate !== null && winRate !== null ? r1(winRate - breakEvenWinRate) : null,
    costDragPct: grossProfit > 0 ? r1((100 * grossWinners.reduce((s, t) => s + t.charges, 0)) / grossProfit) : null,
    grossPositiveNetNegative: valid.filter((t) => t.grossPnl > 0 && t.netPnl <= 0).length,
    avgRiskRupees: n ? Math.round(valid.reduce((s, t) => s + t.riskRupees, 0) / n) : null,
    firstEntry: trades.length ? Math.min(...trades.map((t) => t.entryTime)) : null, lastExit: trades.length ? Math.max(...trades.map((t) => t.exitTime)) : null,
    ambiguousPolicy: policy, drawdownMethod: "Peak-to-trough of cumulative net P&L, independent 1-lot signals ordered by exit time (not a capital-constrained portfolio)",
  };
}

// --- reliability (§11) --------------------------------------------------------------------------------------------------

export interface ReliabilityWeights {
  netExpectancy: number; profitFactor: number; averageNetR: number; drawdown: number; sample: number;
  outOfSample: number; stability: number; coverage: number; paper: number;
}
export interface ReliabilityConfig { version: string; weights: ReliabilityWeights }
export interface ReliabilityComponent {
  key: keyof ReliabilityWeights;
  label: string;
  value: number | null;
  display: string;
  normalisation: string;
  threshold: string;
  maxScore: number;
  score: number | null;
  available: boolean;
  explanation: string;
}
export interface ReliabilityBreakdown {
  version: string;
  /** Sum of available component scores (0-100 scale; never includes unavailable components). */
  score: number;
  /** Highest score reachable with the components that had data. */
  maxAvailable: number;
  complete: boolean;
  status: "COMPLETE" | "INCOMPLETE" | "INSUFFICIENT_EVIDENCE";
  components: ReliabilityComponent[];
  note: string;
}
export interface ReliabilityInput {
  all: StrategyMetrics;
  outOfSample: StrategyMetrics | null;
  profitableWindowsPct: number | null;
  windowsTraded: number;
  coveragePct: number | null;
  /** Forward (live, hypothetical) evaluated signals of this strategy + profile + side - the paper-trading evidence. */
  paper: StrategyMetrics | null;
  minimumTrades: number;
  minimumPaperTrades: number;
  maxDrawdownPct: number;
  referenceCapital: number;
  cohort: string;
  period: string;
  strategyVersion: number | string;
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/**
 * Transparent, reproducible 0-100 reliability. Each component: measured value → normalised 0-1 → × its weight.
 * Sample adequacy only counts toward positive evidence (a large sample of losing trades confirms failure, it doesn't
 * make the strategy more reliable). A component without data is unavailable and scores nothing - the total is shown
 * against what was available, and marked incomplete. A reliability score is not a probability of profit, and a
 * failed mandatory validation check is never overridden by it.
 */
export function reliabilityBreakdown(input: ReliabilityInput, cfg: ReliabilityConfig): ReliabilityBreakdown {
  const w = cfg.weights;
  const a = input.all;
  const comps: ReliabilityComponent[] = [];
  const add = (key: keyof ReliabilityWeights, label: string, value: number | null, display: string, normalisation: string, threshold: string, norm: number | null, explanation: string) => {
    const available = norm !== null;
    comps.push({ key, label, value, display, normalisation, threshold, maxScore: w[key], score: available ? r1(norm! * w[key]) : null, available, explanation });
  };
  const n = a.validTrades;
  const has = n > 0;
  const expR = has && a.netExpectancy !== null && a.avgRiskRupees ? a.netExpectancy / a.avgRiskRupees : null;
  add("netExpectancy", "Net expectancy", a.netExpectancy, a.netExpectancy === null ? "n/a" : `₹${a.netExpectancy.toLocaleString("en-IN")} per trade`,
    "linear: 0 at ≤ ₹0, full at +0.25 × average risk per trade", "> ₹0", expR === null ? null : clamp01(expR / 0.25),
    expR === null ? "No evaluated trades" : `₹${a.netExpectancy} per trade = ${expR.toFixed(3)} × the average risk ₹${a.avgRiskRupees}`);
  add("profitFactor", "Profit factor", a.profitFactor, a.profitFactor === null ? (a.profitFactorUndefined ? "undefined (no losses)" : "n/a") : a.profitFactor.toFixed(2),
    "linear: 0 at ≤ 1.0, full at ≥ 1.6", "≥ 1.30 (validation)", !has ? null : a.profitFactorUndefined ? (n >= input.minimumTrades ? 1 : null) : a.profitFactor === null ? null : clamp01((a.profitFactor - 1) / 0.6),
    !has ? "No evaluated trades" : a.profitFactorUndefined ? "No losing trades - profit factor undefined; scored only with an adequate sample" : `gross wins ÷ gross losses after charges = ${a.profitFactor}`);
  add("averageNetR", "Average net R", a.avgNetR, a.avgNetR === null ? "n/a" : `${a.avgNetR.toFixed(3)}R`, "linear: 0 at ≤ 0R, full at ≥ +0.30R", "> 0R", a.avgNetR === null ? null : clamp01(a.avgNetR / 0.3),
    a.avgNetR === null ? "No evaluated trades" : `mean of each trade's net P&L ÷ its initial risk`);
  const ddPct = has ? (100 * a.maxDrawdown) / input.referenceCapital : null;
  add("drawdown", "Drawdown control", ddPct === null ? null : r1(ddPct), ddPct === null ? "n/a" : `${r1(ddPct)}% of ₹${(input.referenceCapital / 100_000).toFixed(0)}L`,
    `linear: full at 0%, half at the ${input.maxDrawdownPct}% limit, 0 at ≥ ${input.maxDrawdownPct * 2}%`, `≤ ${input.maxDrawdownPct}%`, ddPct === null ? null : clamp01(1 - ddPct / (2 * input.maxDrawdownPct)),
    ddPct === null ? "No evaluated trades" : `max drawdown ₹${a.maxDrawdown.toLocaleString("en-IN")} of the chronological 1-lot series (independent signals, overlapping positions not capital-limited)`);
  const positive = (a.avgNetR ?? -1) > 0 && (a.netExpectancy ?? -1) > 0;
  add("sample", "Sample adequacy", n, `${n} valid trades`, `min(1, trades ÷ ${input.minimumTrades}); counts only when expectancy is positive`, `≥ ${input.minimumTrades} trades`,
    !has ? null : positive ? clamp01(n / input.minimumTrades) : 0,
    !has ? "No evaluated trades" : positive ? `${n} of ${input.minimumTrades} required` : `${n} trades, but expectancy is not positive - a larger losing sample confirms failure and earns no reliability`);
  const o = input.outOfSample;
  add("outOfSample", "Out-of-sample performance", o?.avgNetR ?? null, !o || o.validTrades === 0 ? "no out-of-sample trades" : `${o.validTrades} trades, ${o.avgNetR?.toFixed(3)}R avg, ₹${o.netPnl.toLocaleString("en-IN")}`,
    "linear on out-of-sample average net R: 0 at ≤ 0R, full at ≥ +0.30R (needs ≥ 10 trades)", "positive net, > 0R", !o || o.validTrades < 10 || o.avgNetR === null ? null : clamp01(o.avgNetR / 0.3),
    !o || o.validTrades < 10 ? `Only ${o?.validTrades ?? 0} out-of-sample trades - too few to score` : "untouched final slice of the period, judged on the frozen configuration");
  add("stability", "Performance stability", input.profitableWindowsPct, input.profitableWindowsPct === null ? "n/a" : `${r1(input.profitableWindowsPct)}% of ${input.windowsTraded} walk-forward windows profitable`,
    "linear: 0 at ≤ 50% profitable windows, full at ≥ 83%", "≥ 70% (validation)", input.profitableWindowsPct === null || input.windowsTraded < 3 ? null : clamp01((input.profitableWindowsPct - 50) / 33),
    input.windowsTraded < 3 ? "Fewer than 3 windows had trades" : "share of chronological windows with positive net P&L");
  add("coverage", "Evaluation coverage", input.coveragePct, input.coveragePct === null ? "n/a" : `${r1(input.coveragePct)}%`, "linear: 0 at ≤ 80%, full at ≥ 95%", "≥ 95%",
    input.coveragePct === null ? null : clamp01((input.coveragePct - 80) / 15), "evaluated signals ÷ signals due for evaluation");
  const p = input.paper;
  add("paper", "Paper-trading performance", p?.avgNetR ?? null, !p || p.validTrades === 0 ? "no forward evaluations" : `${p.validTrades} forward trades, ${p.avgNetR?.toFixed(3)}R avg`,
    `linear on forward average net R: 0 at ≤ 0R, full at ≥ +0.30R (needs ≥ ${input.minimumPaperTrades} trades)`, `≥ ${input.minimumPaperTrades} forward trades, > 0R`,
    !p || p.validTrades < input.minimumPaperTrades || p.avgNetR === null ? null : clamp01(p.avgNetR / 0.3),
    !p || p.validTrades < input.minimumPaperTrades ? `${p?.validTrades ?? 0} of ${input.minimumPaperTrades} forward-evaluated signals - not scored` : "live signals evaluated forward (hypothetical, never real orders)");
  const score = r1(comps.reduce((s, c) => s + (c.score ?? 0), 0));
  const maxAvailable = comps.filter((c) => c.available).reduce((s, c) => s + c.maxScore, 0);
  const complete = comps.every((c) => c.available);
  return {
    version: cfg.version, score, maxAvailable, complete,
    status: n === 0 ? "INSUFFICIENT_EVIDENCE" : complete ? "COMPLETE" : "INCOMPLETE", components: comps,
    note: `Cohort ${input.cohort}, ${input.period}, strategy v${input.strategyVersion}. A reliability score is not a probability of profit; failed mandatory validation checks are never overridden by it.`,
  };
}

// --- validation states (§9-§10) -----------------------------------------------------------------------------------------

export type ValidationState = "NOT_VALIDATED" | "INSUFFICIENT_DATA" | "PRELIMINARY" | "VALIDATED" | "UNDER_REVIEW" | "DEGRADED" | "FAILED" | "RESEARCH_ONLY" | "DISABLED";
export type StrategyLifecycleStatus = "UNVALIDATED" | "RESEARCH" | "PAPER_TESTING" | "VALIDATED" | "SUSPENDED";

/** Product lifecycle labels. Only a fully validated strategy can be actionable. */
export function strategyLifecycleStatus(state: ValidationState): StrategyLifecycleStatus {
  if (state === "DISABLED" || state === "DEGRADED" || state === "FAILED") return "SUSPENDED";
  if (state === "VALIDATED") return "VALIDATED";
  if (state === "UNDER_REVIEW") return "PAPER_TESTING";
  if (state === "PRELIMINARY" || state === "RESEARCH_ONLY") return "RESEARCH";
  return "UNVALIDATED";
}
export interface ValidationRequirements {
  version: string;
  minimumTrades: number;
  minimumProfitFactor: number;
  minimumAvgNetR: number;
  minimumExpectancy: number;
  minimumCoveragePct: number;
  maxDrawdownPct: number;
  maxConsecutiveLosses: number;
  minimumProfitableWindowsPct: number;
  requireOutOfSample: boolean;
  requirePaperTrading: boolean;
  minimumPaperTrades: number;
  minimumPaperProfitFactor: number;
  referenceCapital: number;
  minimumCohortSample?: number;
}
export interface ValidationCheck { key: string; label: string; required: string; value: string; passed: boolean | null; mandatory: boolean }
export interface ValidationDecision { status: ValidationState; evidenceStatus: ValidationState; checks: ValidationCheck[]; reasons: string[]; summary: string }

/**
 * Strategy validation state, separate from the technical opportunity status.
 * Order: DISABLED (admin) → no data → INSUFFICIENT_DATA → FAILED (negative net / expectancy / R, or PF < 1) →
 * PRELIMINARY (positive but a requirement unmet, incl. missing paper-trading evidence) → UNDER_REVIEW (paper negative)
 * → VALIDATED. A strategy that isn't enabled for production is RESEARCH_ONLY unless its evidence FAILED (shown as
 * evidenceStatus either way). Degradation (from the monitor) overrides VALIDATED.
 */
export function validationStateOf(input: {
  all: StrategyMetrics; outOfSample: StrategyMetrics | null; profitableWindowsPct: number | null; coveragePct: number | null;
  paper: StrategyMetrics | null; rules: ValidationRequirements; enabled: boolean; adminDisabled?: boolean; degradation?: DegradationResult | null;
}): ValidationDecision {
  const { all: a, rules: q } = input;
  const ddPct = (100 * a.maxDrawdown) / q.referenceCapital;
  const o = input.outOfSample;
  const p = input.paper;
  const paperEnough = !!p && p.validTrades >= q.minimumPaperTrades;
  const checks: ValidationCheck[] = [
    { key: "trades", label: "Evaluated trades", required: `≥ ${q.minimumTrades}`, value: String(a.validTrades), passed: a.validTrades >= q.minimumTrades, mandatory: true },
    { key: "net", label: "Net P&L after costs", required: "> ₹0", value: `₹${a.netPnl.toLocaleString("en-IN")}`, passed: a.validTrades ? a.netPnl > 0 : null, mandatory: true },
    { key: "pf", label: "Profit factor", required: `≥ ${q.minimumProfitFactor}`, value: a.profitFactor === null ? (a.profitFactorUndefined ? "undefined (no losses)" : "n/a") : String(a.profitFactor), passed: a.validTrades ? (a.profitFactorUndefined ? true : (a.profitFactor ?? 0) >= q.minimumProfitFactor) : null, mandatory: true },
    { key: "avgR", label: "Average net R", required: `> ${q.minimumAvgNetR}R`, value: a.avgNetR === null ? "n/a" : `${a.avgNetR}R`, passed: a.avgNetR === null ? null : a.avgNetR > q.minimumAvgNetR, mandatory: true },
    { key: "expectancy", label: "Net expectancy", required: `> ₹${q.minimumExpectancy}`, value: a.netExpectancy === null ? "n/a" : `₹${a.netExpectancy}`, passed: a.netExpectancy === null ? null : a.netExpectancy > q.minimumExpectancy, mandatory: true },
    { key: "coverage", label: "Evaluation coverage", required: `≥ ${q.minimumCoveragePct}%`, value: input.coveragePct === null ? "n/a" : `${r1(input.coveragePct)}%`, passed: input.coveragePct === null ? null : input.coveragePct >= q.minimumCoveragePct, mandatory: true },
    { key: "drawdown", label: "Max drawdown", required: `≤ ${q.maxDrawdownPct}% of ₹${(q.referenceCapital / 100_000).toFixed(0)}L`, value: `${r1(ddPct)}%`, passed: a.validTrades ? ddPct <= q.maxDrawdownPct : null, mandatory: true },
    { key: "streak", label: "Max consecutive losses", required: `≤ ${q.maxConsecutiveLosses}`, value: String(a.maxConsecutiveLosses), passed: a.validTrades ? a.maxConsecutiveLosses <= q.maxConsecutiveLosses : null, mandatory: true },
    { key: "windows", label: "Profitable walk-forward windows", required: `≥ ${q.minimumProfitableWindowsPct}%`, value: input.profitableWindowsPct === null ? "n/a" : `${r1(input.profitableWindowsPct)}%`, passed: input.profitableWindowsPct === null ? null : input.profitableWindowsPct >= q.minimumProfitableWindowsPct, mandatory: true },
    { key: "oos", label: "Out-of-sample net", required: "> ₹0", value: !o || !o.validTrades ? "no trades" : `₹${o.netPnl.toLocaleString("en-IN")} over ${o.validTrades}`, passed: !o || !o.validTrades ? null : o.netPnl > 0 && (o.avgNetR ?? -1) > 0, mandatory: q.requireOutOfSample },
    { key: "paper", label: "Paper / forward trading", required: `≥ ${q.minimumPaperTrades} forward trades, PF ≥ ${q.minimumPaperProfitFactor}, > 0R`, value: !p || !p.validTrades ? "none yet" : `${p.validTrades} trades, PF ${p.profitFactor ?? "n/a"}, ${p.avgNetR}R`, passed: !paperEnough ? null : (p!.avgNetR ?? -1) > 0 && (p!.profitFactorUndefined || (p!.profitFactor ?? 0) >= q.minimumPaperProfitFactor), mandatory: q.requirePaperTrading },
  ];
  const by = (k: string) => checks.find((c) => c.key === k)!;
  const reasons = checks.filter((c) => c.mandatory && c.passed === false).map((c) => `${c.label} ${c.value} (needs ${c.required})`);
  let evidence: ValidationState;
  if (a.validTrades === 0) evidence = "NOT_VALIDATED";
  else if (a.validTrades < q.minimumTrades) evidence = "INSUFFICIENT_DATA";
  else if (a.netPnl <= 0 || (a.netExpectancy ?? 0) <= 0 || (a.avgNetR ?? 0) <= 0 || (!a.profitFactorUndefined && (a.profitFactor ?? 0) < 1)) evidence = "FAILED";
  else {
    const historical = checks.filter((c) => c.mandatory && c.key !== "paper");
    const historicalOk = historical.every((c) => c.passed === true);
    const paper = by("paper");
    if (!historicalOk) evidence = "PRELIMINARY";
    else if (q.requirePaperTrading && paper.passed === false) evidence = "UNDER_REVIEW";
    else if (q.requirePaperTrading && paper.passed !== true) evidence = "PRELIMINARY";
    else evidence = "VALIDATED";
  }
  if (evidence === "VALIDATED" && input.degradation && input.degradation.state !== "OK" && input.degradation.state !== "INSUFFICIENT") evidence = input.degradation.state;
  if (evidence === "INSUFFICIENT_DATA") reasons.unshift(`${a.validTrades} of ${q.minimumTrades} required evaluated trades`);
  if (evidence === "PRELIMINARY" && by("paper").passed !== true && q.requirePaperTrading && reasons.length === 0) reasons.push(`paper / forward trading evidence: ${by("paper").value} (needs ${by("paper").required})`);
  const status: ValidationState = input.adminDisabled ? "DISABLED" : !input.enabled && evidence !== "FAILED" ? "RESEARCH_ONLY" : evidence;
  const summary = status === "DISABLED" ? "Administratively disabled"
    : status === "RESEARCH_ONLY" ? `Research only (not enabled for production) - evidence ${evidence.replace(/_/g, " ").toLowerCase()}`
    : evidence === "VALIDATED" ? "All historical, out-of-sample and paper-trading requirements met"
    : evidence === "FAILED" ? `Failed: ${reasons.slice(0, 2).join("; ")}`
    : evidence === "NOT_VALIDATED" ? "No evaluated trades yet"
    : `${evidence.replace(/_/g, " ").toLowerCase()}: ${reasons.slice(0, 2).join("; ") || "requirements incomplete"}`;
  return { status, evidenceStatus: evidence, checks, reasons, summary };
}

// --- degradation (§29) --------------------------------------------------------------------------------------------------

export interface DegradationConfig { window: number; degradedAvgNetR: number; reviewProfitFactor: number; degradedProfitFactor: number }
export interface DegradationResult { state: "OK" | "UNDER_REVIEW" | "DEGRADED" | "INSUFFICIENT"; window: number; rolling: StrategyMetrics | null; reasons: string[] }

/**
 * Rolling window of the most recent forward-evaluated trades. Needs a full window - a few losing trades never trigger
 * anything (and nothing here changes parameters: it only restricts new opportunities until reviewed).
 */
export function degradationOf(forward: EvalTrade[], cfg: DegradationConfig): DegradationResult {
  const valid = forward.filter((t) => t.outcome !== "UNAVAILABLE").sort((a, b) => a.exitTime - b.exitTime);
  if (valid.length < cfg.window) return { state: "INSUFFICIENT", window: cfg.window, rolling: null, reasons: [`${valid.length} of ${cfg.window} forward trades in the rolling window`] };
  const rolling = metricsOf(valid.slice(-cfg.window));
  const reasons: string[] = [];
  const pf = rolling.profitFactorUndefined ? Infinity : rolling.profitFactor ?? 0;
  if ((rolling.avgNetR ?? 0) <= cfg.degradedAvgNetR) reasons.push(`rolling average ${rolling.avgNetR}R ≤ ${cfg.degradedAvgNetR}R`);
  if (pf < cfg.degradedProfitFactor) reasons.push(`rolling profit factor ${rolling.profitFactor} < ${cfg.degradedProfitFactor}`);
  if (reasons.length) return { state: "DEGRADED", window: cfg.window, rolling, reasons };
  if (pf < cfg.reviewProfitFactor) return { state: "UNDER_REVIEW", window: cfg.window, rolling, reasons: [`rolling profit factor ${rolling.profitFactor} < ${cfg.reviewProfitFactor}`] };
  return { state: "OK", window: cfg.window, rolling, reasons: [] };
}

// --- cohorts (§7-§8) ----------------------------------------------------------------------------------------------------

export interface Cohort { dimension: string; value: string; trades: number; sufficient: boolean; netPnl: number; avgNetR: number | null; winRate: number | null; profitFactor: number | null; netExpectancy: number | null }

export function cohortRow(dimension: string, value: string, ts: EvalTrade[], minSample: number): Cohort {
  const m = metricsOf(ts);
  return { dimension, value, trades: m.validTrades, sufficient: m.validTrades >= minSample, netPnl: m.netPnl, avgNetR: m.avgNetR, winRate: m.winRate, profitFactor: m.profitFactor, netExpectancy: m.netExpectancy };
}

/** Predefined segmentation: one table per dimension, every value with its own metrics and a sample-size flag. */
export function cohortsOf(trades: EvalTrade[], dimensions: string[], minSample: number): Record<string, Cohort[]> {
  const out: Record<string, Cohort[]> = {};
  for (const d of dimensions) {
    const groups = new Map<string, EvalTrade[]>();
    for (const t of trades) { const v = t.tags[d] ?? "unknown"; groups.set(v, [...(groups.get(v) ?? []), t]); }
    out[d] = [...groups].map(([v, ts]) => cohortRow(d, v, ts, minSample)).sort((a, b) => b.trades - a.trades);
  }
  return out;
}

export interface HierarchyLevel { level: string; cohort: string; trades: number; sufficient: boolean; netPnl: number | null; avgNetR: number | null; profitFactor: number | null; winRate: number | null; role: "DECISION" | "CONTEXT" | "INFORMATION_ONLY"; note: string }

/**
 * Hierarchical evidence for one opportunity. The DECISION cohort is always strategy + version + profile + direction
 * across the validated universe; narrower cohorts (regime, sector, instrument) are shown with their sample size but are
 * information only - they never replace the decision cohort, and a profitable small subset can't override a failed
 * parent (promotion requires independent validation). Fallback policy: none - an insufficient decision cohort is
 * INSUFFICIENT_DATA, never silently replaced by the overall strategy.
 */
export function hierarchyOf(levels: Array<Omit<HierarchyLevel, "sufficient" | "note"> & { minSample: number }>): HierarchyLevel[] {
  return levels.map((l) => ({
    level: l.level, cohort: l.cohort, trades: l.trades, sufficient: l.trades >= l.minSample, netPnl: l.netPnl, avgNetR: l.avgNetR, profitFactor: l.profitFactor, winRate: l.winRate, role: l.role,
    note: l.role === "DECISION" ? "This cohort decides the validation status"
      : l.trades < l.minSample ? `${l.trades} of ${l.minSample} trades - insufficient evidence, shown for information only`
      : l.role === "CONTEXT" ? "Broader context" : "Narrower cohort - information only; can't override the decision cohort without independent validation",
  }));
}

// --- failure, excursion and exit analysis (§6, §14, §23-§24) ------------------------------------------------------------

export interface Finding { category: "ENTRY" | "STOP_LOSS" | "TARGET" | "MARKET_CONDITION" | "FINANCIAL"; finding: string; metric: string; value: string; comparison: string; sample: number; supported: boolean }

/**
 * Measured explanations only. Each finding states its metric, the measured value, what it was compared with and the
 * sample behind it; a finding is `supported` only when its predefined threshold is crossed with at least `minSample`
 * trades in every group compared. Unsupported candidates are returned too (marked) so the analysis is auditable.
 */
export function failureAnalysis(trades: EvalTrade[], minSample: number): Finding[] {
  const f: Finding[] = [];
  const valid = trades.filter((t) => t.outcome !== "UNAVAILABLE");
  const n = valid.length;
  if (!n) return f;
  const all = metricsOf(valid);
  const losers = valid.filter((t) => t.netPnl < 0);
  const share = (xs: EvalTrade[], p: (t: EvalTrade) => boolean) => (xs.length ? (100 * xs.filter(p).length) / xs.length : 0);
  const fmtR = (x: number | null) => (x === null ? "n/a" : `${x.toFixed(3)}R`);
  const compare = (category: Finding["category"], dimension: string, label: (v: string) => string) => {
    const groups = cohortsOf(valid, [dimension], minSample)[dimension].filter((c) => c.value !== "unknown");
    const sufficient = groups.filter((g) => g.sufficient);
    if (sufficient.length < 2) return;
    const worst = [...sufficient].sort((a, b) => (a.avgNetR ?? 0) - (b.avgNetR ?? 0))[0];
    const rest = valid.filter((t) => (t.tags[dimension] ?? "unknown") !== worst.value && (t.tags[dimension] ?? "unknown") !== "unknown");
    const restM = metricsOf(rest);
    const gap = (restM.avgNetR ?? 0) - (worst.avgNetR ?? 0);
    f.push({ category, finding: label(worst.value), metric: `average net R by ${dimension}`, value: `${worst.value}: ${fmtR(worst.avgNetR)} over ${worst.trades}`, comparison: `other ${dimension} values: ${fmtR(restM.avgNetR)} over ${restM.validTrades}`, sample: worst.trades, supported: (worst.avgNetR ?? 0) < 0 && gap >= 0.1 && restM.validTrades >= minSample });
  };
  // Entry
  const quickStops = share(valid, (t) => (t.exitReason === "STOP" || t.exitReason === "AMBIGUOUS_STOP") && t.holdingBars <= 2);
  f.push({ category: "ENTRY", finding: "Entries reverse immediately (stopped within 2 bars) - entering late / false breakouts", metric: "share of trades stopped within 2 bars", value: `${r1(quickStops)}%`, comparison: "threshold 25%", sample: n, supported: n >= minSample && quickStops >= 25 });
  compare("ENTRY", "htfAlignment", (v) => `Entries with higher-timeframe alignment "${v}" perform worst`);
  // Stop-loss
  const stopped = valid.filter((t) => t.exitReason === "STOP" || t.exitReason === "AMBIGUOUS_STOP");
  const measuredPost = stopped.filter((t) => t.postStopReachedT1 !== null && t.postStopReachedT1 !== undefined);
  if (measuredPost.length) {
    const v = share(measuredPost, (t) => t.postStopReachedT1 === true);
    f.push({ category: "STOP_LOSS", finding: "Stopped out, then price reached T1 within the holding window - stop may sit inside normal volatility", metric: "share of stop-outs later reaching T1 (counterfactual, post-exit)", value: `${r1(v)}%`, comparison: "threshold 30%", sample: measuredPost.length, supported: measuredPost.length >= minSample && v >= 30 });
  }
  const tight = valid.filter((t) => t.stopAtrMultiple !== null && t.stopAtrMultiple !== undefined && t.stopAtrMultiple < 1);
  const wide = valid.filter((t) => t.stopAtrMultiple !== null && t.stopAtrMultiple !== undefined && t.stopAtrMultiple >= 1);
  if (tight.length && wide.length) {
    const tm = metricsOf(tight), wm = metricsOf(wide);
    f.push({ category: "STOP_LOSS", finding: "Stops under 1 ATR perform worse than wider stops", metric: "average net R by stop distance", value: `< 1 ATR: ${fmtR(tm.avgNetR)} over ${tm.validTrades}`, comparison: `≥ 1 ATR: ${fmtR(wm.avgNetR)} over ${wm.validTrades}`, sample: tm.validTrades, supported: tm.validTrades >= minSample && wm.validTrades >= minSample && (tm.avgNetR ?? 0) < 0 && (wm.avgNetR ?? 0) - (tm.avgNetR ?? 0) >= 0.1 });
  }
  // Target
  const giveBack = losers.length ? share(losers, (t) => t.mfeR >= 1) : 0;
  f.push({ category: "TARGET", finding: "Losing trades were 1R+ in profit first - profit not protected / target too far", metric: "share of losers with MFE ≥ 1R", value: `${r1(giveBack)}%`, comparison: "threshold 25%", sample: losers.length, supported: losers.length >= minSample && giveBack >= 25 });
  const t1ThenLoss = share(valid, (t) => t.barsToT1 !== null && t.barsToT1 !== undefined && t.netPnl < 0);
  f.push({ category: "TARGET", finding: "T1 reached, then the trade still lost (full exit at a later target)", metric: "share of trades touching T1 that ended in a net loss", value: `${r1(t1ThenLoss)}% of all trades`, comparison: "threshold 10%", sample: n, supported: n >= minSample && t1ThenLoss >= 10 });
  const timeouts = valid.filter((t) => t.exitReason === "TIME" || t.exitReason === "END_OF_DATA");
  if (timeouts.length) {
    const tm = metricsOf(timeouts);
    f.push({ category: "TARGET", finding: "Time exits lose money - no follow-through within the holding period", metric: "average net R of time exits", value: `${fmtR(tm.avgNetR)} over ${tm.validTrades}`, comparison: "< 0R", sample: tm.validTrades, supported: tm.validTrades >= minSample && (tm.avgNetR ?? 0) < 0 });
  }
  // Market conditions
  compare("MARKET_CONDITION", "regime", (v) => `Worst in the ${v.toLowerCase().replace(/_/g, " ")} regime`);
  compare("MARKET_CONDITION", "volatility", (v) => `Worst in ${v.toLowerCase().replace(/_/g, " ")}`);
  compare("MARKET_CONDITION", "rvolRange", (v) => `Worst with relative volume ${v}`);
  compare("MARKET_CONDITION", "adxRange", (v) => `Worst with ADX ${v}`);
  const gaps = valid.filter((t) => t.gapThroughStop);
  if (gaps.length) {
    const loss = Math.abs(gaps.reduce((s, t) => s + Math.min(0, t.netPnl), 0));
    const totalLoss = Math.abs(losers.reduce((s, t) => s + t.netPnl, 0));
    const v = totalLoss > 0 ? (100 * loss) / totalLoss : 0;
    f.push({ category: "MARKET_CONDITION", finding: "Gaps through the stop drive a large share of losses (overnight exposure)", metric: "share of total net loss from gap-through-stop exits", value: `${r1(v)}% (${gaps.length} trades)`, comparison: "threshold 20%", sample: gaps.length, supported: gaps.length >= minSample && v >= 20 });
  }
  // Financial
  if (all.costDragPct !== null) f.push({ category: "FINANCIAL", finding: "Transaction costs consume a large share of gross profit", metric: "charges on winning trades ÷ their gross profit", value: `${all.costDragPct}%`, comparison: "threshold 20%", sample: all.wins, supported: all.wins >= minSample && all.costDragPct >= 20 });
  f.push({ category: "FINANCIAL", finding: "Trades profitable before costs became losses after charges", metric: "gross > 0 but net ≤ 0", value: `${all.grossPositiveNetNegative} of ${n} (${r1((100 * all.grossPositiveNetNegative) / n)}%)`, comparison: "threshold 5%", sample: n, supported: n >= minSample && (100 * all.grossPositiveNetNegative) / n >= 5 });
  if (all.breakEvenWinRate !== null && all.winRate !== null) f.push({ category: "FINANCIAL", finding: "Win rate below the break-even win rate for its average win / loss", metric: "actual − break-even win rate", value: `${all.winRate}% vs ${all.breakEvenWinRate}% required`, comparison: "< 0", sample: n, supported: n >= minSample && all.winRate < all.breakEvenWinRate });
  f.push({ category: "FINANCIAL", finding: "Negative expectancy", metric: "net expectancy per trade", value: `₹${all.netExpectancy} (${fmtR(all.avgNetR)})`, comparison: "≤ 0", sample: n, supported: n >= minSample && (all.netExpectancy ?? 0) <= 0 });
  return f;
}

const quantile = (xs: number[], q: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return r2(s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))]);
};

/** MFE / MAE (during the trade only) and time-to-event statistics. */
export function excursionOf(trades: EvalTrade[]) {
  const v = trades.filter((t) => t.outcome !== "UNAVAILABLE");
  const winners = v.filter((t) => t.netPnl > 0);
  const losers = v.filter((t) => t.netPnl < 0);
  const nums = (xs: Array<number | null | undefined>) => xs.filter((x): x is number => x !== null && x !== undefined);
  const avg = (xs: number[]) => { const m = mean(xs); return m === null ? null : r2(m); };
  return {
    trades: v.length,
    mfeR: { p25: quantile(v.map((t) => t.mfeR), 0.25), median: quantile(v.map((t) => t.mfeR), 0.5), p75: quantile(v.map((t) => t.mfeR), 0.75), avg: avg(v.map((t) => t.mfeR)) },
    maeR: { p25: quantile(v.map((t) => t.maeR), 0.25), median: quantile(v.map((t) => t.maeR), 0.5), p75: quantile(v.map((t) => t.maeR), 0.75), avg: avg(v.map((t) => t.maeR)) },
    avgBarsToMfe: avg(nums(v.map((t) => t.barsToMfe))), avgBarsToMae: avg(nums(v.map((t) => t.barsToMae))),
    avgBarsToT1: avg(nums(v.map((t) => t.barsToT1))), avgBarsToT2: avg(nums(v.map((t) => t.barsToT2))), avgBarsToT3: avg(nums(v.map((t) => t.barsToT3))),
    avgBarsToStop: avg(nums(v.map((t) => t.barsToStop))), avgHoldingBars: avg(v.map((t) => t.holdingBars)),
    losersWithMfeAbove1R: losers.length ? pctOf(losers.filter((t) => t.mfeR >= 1).length, losers.length) : null,
    winnersWithMaeAbove08R: winners.length ? pctOf(winners.filter((t) => t.maeR >= 0.8).length, winners.length) : null,
    losersNeverPositive: losers.length ? pctOf(losers.filter((t) => t.mfeR < 0.25).length, losers.length) : null,
    note: "MFE / MAE run from the fill to the exit only; post-exit movement is kept separately as counterfactual research.",
  };
}

/** Target effectiveness and exit-reason performance (§23). */
export function exitAnalysisOf(trades: EvalTrade[]) {
  const v = trades.filter((t) => t.outcome !== "UNAVAILABLE");
  const n = v.length;
  const reached = (k: "barsToT1" | "barsToT2" | "barsToT3") => v.filter((t) => t[k] !== null && t[k] !== undefined);
  const stopBeforeT1 = v.filter((t) => (t.exitReason === "STOP" || t.exitReason === "AMBIGUOUS_STOP") && (t.barsToT1 === null || t.barsToT1 === undefined));
  const t1ThenStop = v.filter((t) => t.barsToT1 !== null && t.barsToT1 !== undefined && (t.exitReason === "STOP" || t.exitReason === "AMBIGUOUS_STOP" || t.exitReason === "TRAIL"));
  const reasons = new Map<string, EvalTrade[]>();
  for (const t of v) reasons.set(t.exitReason, [...(reasons.get(t.exitReason) ?? []), t]);
  const all = metricsOf(v);
  return {
    trades: n,
    t1HitRate: pctOf(reached("barsToT1").length, n), t2HitRate: pctOf(reached("barsToT2").length, n), t3HitRate: pctOf(reached("barsToT3").length, n),
    stopBeforeT1Rate: pctOf(stopBeforeT1.length, n), t1FollowedByStopRate: pctOf(t1ThenStop.length, n),
    byExitReason: [...reasons].map(([reason, ts]) => { const m = metricsOf(ts); return { reason, trades: m.validTrades, avgNetR: m.avgNetR, netPnl: m.netPnl, winRate: m.winRate }; }).sort((a, b) => b.trades - a.trades),
    costImpactPct: all.grossPnl !== 0 ? r1((100 * all.charges) / Math.abs(all.grossPnl)) : null,
    breakEven: { required: all.breakEvenWinRate, actual: all.winRate, difference: all.winRateEdge, avgNetProfit: all.avgWin, avgNetLoss: all.avgLoss, netExpectancy: all.netExpectancy,
      applicability: (() => { const timed = v.filter((t) => !["STOP", "AMBIGUOUS_STOP", "TARGET"].includes(t.exitReason)).length; return n && timed / n > 0.2 ? `Approximate: ${pctOf(timed, n)}% of trades exited on time / session / trail, not a fixed target or stop - use the full outcome distribution above` : "Fixed target + fixed stop dominate - binary break-even model applies"; })() },
  };
}

// --- bucket helpers for cohort tags ------------------------------------------------------------------------------------

export const adxRange = (x: number | null) => (x === null ? "unknown" : x < 15 ? "< 15" : x < 20 ? "15-20" : x < 25 ? "20-25" : x < 35 ? "25-35" : "35+");
export const rsiRange = (x: number | null) => (x === null ? "unknown" : x < 30 ? "< 30" : x < 45 ? "30-45" : x < 55 ? "45-55" : x < 70 ? "55-70" : "70+");
export const rvolRange = (x: number | null) => (x === null ? "unknown (index / no volume)" : x < 0.8 ? "< 0.8" : x < 1.2 ? "0.8-1.2" : x < 2 ? "1.2-2" : "2+");
export const scoreRange = (x: number) => (x < 60 ? "< 60" : x < 70 ? "60-70" : x < 80 ? "70-80" : x < 90 ? "80-90" : "90+");
export const stopAtrRange = (x: number | null) => (x === null ? "unknown" : x < 1 ? "< 1 ATR" : x < 1.5 ? "1-1.5 ATR" : x < 2.5 ? "1.5-2.5 ATR" : "2.5+ ATR");
export const rrRange = (x: number | null) => (x === null ? "unknown" : x < 1.5 ? "< 1.5" : x < 2 ? "1.5-2" : x < 3 ? "2-3" : "3+");
export const holdingRange = (bars: number, profile: string) => {
  const perDay = profile === "INTRADAY" ? 25 : profile === "SWING" ? 7 : 2;
  const days = bars / perDay;
  return profile === "INTRADAY" ? (bars <= 4 ? "≤ 1 hour" : bars <= 12 ? "1-3 hours" : "3+ hours") : days <= 1 ? "≤ 1 day" : days <= 3 ? "1-3 days" : days <= 7 ? "3-7 days" : "7+ days";
};
export const COHORT_DIMENSIONS = ["side", "instrument", "sector", "segment", "regime", "volatility", "adxRange", "rsiRange", "rvolRange", "htfAlignment", "timeOfDay", "dayOfWeek", "scoreRange", "stopAtrRange", "rrRange", "holding", "exitReason"];
/** Dimensions the spec lists that the stored history can't supply - reported as unavailable, never guessed. */
export const UNAVAILABLE_DIMENSIONS = [
  { dimension: "Open interest conditions", reason: "No historical futures OI (OI snapshots collected only since 2026-11-27)" },
  { dimension: "Expiry proximity", reason: "No historical expiry / rollover calendar - only current contracts are stored" },
  { dimension: "Entry type", reason: "All replayed trades use the same LIMIT_ZONE entry; alternatives are in the scenario experiments" },
];
