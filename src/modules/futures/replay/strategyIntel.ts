import { roundTripCharges } from "../calculations/charges.js";
import type { RadarConfig } from "../configurations/radar.config.js";
import type { Profile } from "../strategies/types.js";
import {
  adxRange, COHORT_DIMENSIONS, cohortsOf, cohortRow, excursionOf, exitAnalysisOf, failureAnalysis, holdingRange, metricsOf, reliabilityBreakdown, rrRange, rsiRange, rvolRange, scoreRange,
  stopAtrRange, UNAVAILABLE_DIMENSIONS, validationStateOf, type DegradationResult, type EvalTrade, type StrategyMetrics, type ValidationRequirements,
} from "../calculations/strategyValidation.js";
import type { Recommendation, SimulatedTrade } from "./simulate.js";
import type { ValidationRules } from "./analysis.js";

/**
 * Strategy intelligence for the replay (research only): every strategy evaluated on its own, per profile and direction.
 * 1. Audits each simulated trade against the evaluation rules (P&L, charges, slippage, exits, look-ahead, duplicates).
 * 2. Tags each trade with the conditions at its signal for predefined segmentation.
 * 3. Validation state, reliability breakdown, cohorts, measured failure analysis, MFE / MAE and exit analysis.
 */

export const EVALUATION_VERSION = "replay-eval-v2";
const IST = 19_800_000;
const istDay = (t: number) => Math.floor((t + IST) / 86_400_000);
const istMinute = (t: number) => Math.floor(((t + IST) % 86_400_000) / 60_000);
const WEEKDAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export interface TaggedTrade {
  trade: SimulatedTrade;
  rec: Recommendation;
  sector: string;
  stopAtr: number | null;
  /** Counterfactual (post-exit) - kept separate from the trade's own MFE / MAE. */
  postStopReachedT1: boolean | null;
}

export interface StrategyAgg {
  profile: Profile;
  strategyId: string;
  strategyVersion: number;
  sides: Array<"BUY" | "SELL">;
  /** Unique READY recommendations by side, and those that couldn't be evaluated for lack of data. */
  issued: Record<string, number>;
  dataUnavailable: Record<string, number>;
  tagged: TaggedTrade[];
}

function timeOfDay(t: number): string {
  const m = istMinute(t);
  return m < 600 ? "09:15-10:00" : m < 690 ? "10:00-11:30" : m < 810 ? "11:30-13:30" : m < 870 ? "13:30-14:30" : "14:30-15:30";
}

export function toEvalTrade(x: TaggedTrade, profile: Profile): EvalTrade {
  const t = x.trade;
  const s = x.rec.scan;
  const htf = s.higherTimeframe;
  const want = t.side === "BUY" ? 1 : -1;
  const align = htf.primary === want && htf.confirmation === want ? "both agree" : htf.primary === -want || htf.confirmation === -want ? "one or both against" : "neutral / mixed";
  const risk = Math.abs(t.entryPrice - t.stop) * t.lotSize * t.lots;
  return {
    instrument: t.symbol, side: t.side, entryTime: t.entryTime, exitTime: t.exitTime, grossPnl: t.grossPnl, charges: t.charges, netPnl: t.netPnl,
    netR: risk > 0 ? t.netPnl / risk : 0, riskRupees: risk, outcome: t.exitReason === "AMBIGUOUS_STOP" ? "AMBIGUOUS" : "VALID", exitReason: t.exitReason,
    mfeR: t.mfeR, maeR: t.maeR, holdingBars: t.holdingBars, barsToMfe: t.barsToMfe ?? null, barsToMae: t.barsToMae ?? null,
    barsToT1: t.barsToT1 ?? null, barsToT2: t.barsToT2 ?? null, barsToT3: t.barsToT3 ?? null, barsToStop: t.barsToStop ?? null,
    postStopReachedT1: x.postStopReachedT1, stopAtrMultiple: x.stopAtr, gapThroughStop: t.gapThroughStop,
    tags: {
      side: t.side, instrument: t.symbol, sector: x.sector, segment: s.segment, regime: s.regime, volatility: s.volatilityRegime,
      adxRange: adxRange(s.indicators.adx), rsiRange: rsiRange(s.indicators.rsi), rvolRange: rvolRange(s.indicators.rvol), htfAlignment: align,
      timeOfDay: timeOfDay(t.entryTime), dayOfWeek: WEEKDAY[new Date(t.entryTime + IST).getUTCDay()], scoreRange: scoreRange(s.confidence),
      stopAtrRange: stopAtrRange(x.stopAtr), rrRange: rrRange(s.netRewardRisk), holding: holdingRange(t.holdingBars, profile), exitReason: t.exitReason,
    },
  };
}

export interface AuditRow { check: string; status: "PASS" | "FAIL" | "WARN" | "LIMITATION"; checked: number; failed: number; detail: string }

/**
 * Re-derives every trade from its own recorded prices and the configured rules. A FAIL here means the evaluation is
 * wrong and must be corrected in a new evaluation version (originals are kept); WARN is a measured bias; LIMITATION is
 * a data gap that can't be fixed from the stored history.
 */
export function auditTrades(tagged: TaggedTrade[], profile: Profile, cfg: { slippageBps: number; maxHoldingBars: number; charges: RadarConfig["charges"]; exitAtTarget: 1 | 2 | 3 }): AuditRow[] {
  const rows: AuditRow[] = [];
  const n = tagged.length;
  const check = (name: string, fails: number, detail: string, status?: AuditRow["status"]) => rows.push({ check: name, status: status ?? (fails ? "FAIL" : "PASS"), checked: n, failed: fails, detail });
  const slip = cfg.slippageBps / 10_000;
  let entryBefore = 0, gross = 0, charges = 0, slipFail = 0, stopFail = 0, targetFail = 0, holdFail = 0, intraday = 0, rFail = 0, sideFail = 0, afterHours = 0, targetLevel = 0;
  for (const { trade: t, rec } of tagged) {
    const dir = t.side === "BUY" ? 1 : -1;
    if (t.entryTime < rec.scan.t) entryBefore++;
    if (rec.scan.signal !== t.side) sideFail++;
    const g = dir * (t.exitPrice - t.entryPrice) * t.lotSize * t.lots;
    if (Math.abs(g - t.grossPnl) > 1) gross++;
    const c = roundTripCharges(t.side === "BUY" ? "LONG" : "SHORT", t.entryPrice, t.exitPrice, t.lotSize * t.lots, cfg.charges);
    if (Math.abs(c - t.charges) > 1) charges++;
    if (t.rawEntry !== undefined && t.rawExit !== undefined && (Math.abs(t.rawEntry * (1 + dir * slip) - t.entryPrice) > 0.011 || Math.abs(t.rawExit * (1 - dir * slip) - t.exitPrice) > 0.011)) slipFail++;
    if ((t.exitReason === "STOP" || t.exitReason === "AMBIGUOUS_STOP") && t.rawExit !== undefined && (t.gapThroughStop ? dir * (t.rawExit - t.stop) > 0.011 : Math.abs(t.rawExit - t.stop) > 0.011)) stopFail++;
    if (t.exitReason === "TARGET" && t.rawExit !== undefined && t.target !== null && Math.abs(t.rawExit - t.target) > 0.011) targetFail++;
    if (t.target !== null && rec.scan.targets[cfg.exitAtTarget - 1] !== undefined && Math.abs(t.target - Math.round(rec.scan.targets[cfg.exitAtTarget - 1] * 100) / 100) > 0.011) targetLevel++;
    if (t.holdingBars > cfg.maxHoldingBars) holdFail++;
    if (profile === "INTRADAY" && istDay(t.entryTime) !== istDay(t.exitTime)) intraday++;
    const m = istMinute(t.entryTime);
    if (m < 555 || m >= 930) afterHours++;
    const risk = Math.abs(t.entryPrice - t.stop) * t.lotSize * t.lots;
    if (risk > 0 && Math.abs(t.netPnl / risk - t.rMultiple) > 0.01) rFail++;
  }
  check("Entry only after the signal bar closed (no look-ahead)", entryBefore, "fill bar opens at or after the scan time");
  check("Trade side matches the signal (BUY / SELL)", sideFail, "BUY P&L = (exit − entry), SELL = (entry − exit)");
  check("Gross P&L = direction × (exit − entry) × lot size × lots", gross, "recomputed from the recorded fills, ₹1 tolerance");
  check("Charges = configured futures charge model on the actual fills", charges, "brokerage, STT (sell side), exchange, SEBI, stamp duty (buy side), GST");
  check("Slippage applied exactly once per fill", slipFail, `entry × (1 ± ${cfg.slippageBps} bps), exit × (1 ∓ ${cfg.slippageBps} bps)`);
  check("Stop exits at the stop, or at the open beyond it on a gap", stopFail, "gap-through-stop exits use the bar's open");
  check("Target exits at the planned target", targetFail, "exit price = target level before slippage");
  check(`Target used = plan T${cfg.exitAtTarget} (backtest exitAtTarget)`, targetLevel, "the simulated exit target is the recommendation's own target");
  check("Holding period within the configured maximum", holdFail, `max ${cfg.maxHoldingBars} entry bars`);
  check("Net R = net P&L ÷ initial risk", rFail, "initial risk = |entry − stop| × quantity, never the moved stop");
  if (profile === "INTRADAY") check("Intraday trades enter and exit the same session", intraday, "session-end exit at the last bar of the day");
  check("Entries inside market hours (no after-market signals)", afterHours, "09:15-15:30 IST");
  const keys = new Map<string, number>();
  for (const { trade: t } of tagged) keys.set(`${t.symbol}:${t.side}:${t.entryTime}`, (keys.get(`${t.symbol}:${t.side}:${t.entryTime}`) ?? 0) + 1);
  check("No duplicate trades (same instrument, side and entry bar)", [...keys.values()].filter((v) => v > 1).length, "one trade per unique recommendation; repeats of an open setup are counted as duplicates, not trades");
  const bySym = new Map<string, SimulatedTrade[]>();
  for (const { trade: t } of tagged) bySym.set(t.symbol, [...(bySym.get(t.symbol) ?? []), t]);
  let overlaps = 0;
  for (const ts of bySym.values()) { ts.sort((a, b) => a.entryTime - b.entryTime); for (let k = 1; k < ts.length; k++) if (ts[k].entryTime < ts[k - 1].exitTime) overlaps++; }
  check("No overlapping trades in the same instrument (one strategy)", overlaps, "a new recommendation waits for the previous one's horizon", overlaps ? "WARN" : "PASS");
  const fillBar = tagged.filter((x) => x.trade.targetOnFillBar).length;
  rows.push({ check: "Target reached on the fill bar after a mid-bar limit fill", status: fillBar ? "WARN" : "PASS", checked: n, failed: fillBar, detail: "intra-bar order unknown - counted as a target exit (optimistic); the live v2 evaluator ignores target touches in the entry candle. See the sensitivity row." });
  const amb = tagged.filter((x) => x.trade.exitReason === "AMBIGUOUS_STOP").length;
  rows.push({ check: "Same-bar stop and target", status: amb ? "WARN" : "PASS", checked: n, failed: amb, detail: "priced at the stop (conservative); excluded-ambiguous metrics reported separately" });
  rows.push({ check: "Capital constraints between strategies", status: "LIMITATION", checked: n, failed: 0, detail: "independent 1-lot signal results: positions across instruments may overlap without a capital limit (portfolio simulation is a separate table)" });
  rows.push({ check: "Futures contract prices / expiry / rollover", status: "LIMITATION", checked: n, failed: 0, detail: "no stored futures-contract history: spot candles stand in (basis 0), no rollover gaps, expiry check unknown" });
  rows.push({ check: "Historical lot sizes", status: "LIMITATION", checked: n, failed: 0, detail: "today's lot sizes are applied to the whole period - rupee totals scale with them; R-multiples are unaffected" });
  rows.push({ check: "Open interest inputs", status: "LIMITATION", checked: n, failed: 0, detail: "no OI history - OI factors score as missing (renormalised), OI-based conditions can't pass" });
  return rows;
}

export interface IntelRecord {
  profile: Profile; strategyId: string; strategyVersion: number; side: "BUY" | "SELL";
  status: string; evidenceStatus: string; reliability: number; reliabilityMax: number; reliabilityComplete: boolean;
  components: unknown; metrics: unknown; checks: unknown; cohorts: unknown; levels: unknown; failure: unknown; excursion: unknown; exits: unknown; audit: unknown;
  period: { from: string; to: string; inSampleTo: string; instruments: number };
  summaryLine: string;
}

/** One strategy + profile + side's full validation record. `paper` = its forward-evaluated live signals (or null). */
export function intelFor(agg: StrategyAgg, side: "BUY" | "SELL", ctx: {
  period: { from: number; to: number }; rules: ValidationRules; req: ValidationRequirements; reliability: RadarConfig["reliability"];
  enabled: boolean; paper: StrategyMetrics | null; overall: EvalTrade[]; audit: AuditRow[]; instruments: number;
  /** Rolling forward-trade health (degradationOf); undefined = not monitored. */
  degradation?: DegradationResult | null;
}): IntelRecord {
  const own = agg.tagged.filter((x) => x.trade.side === side);
  const trades = own.map((x) => toEvalTrade(x, agg.profile));
  const issued = agg.issued[side] ?? 0;
  const unavailable = agg.dataUnavailable[side] ?? 0;
  const coveragePct = issued ? (100 * (issued - unavailable)) / issued : null;
  const all = metricsOf(trades, { issued });
  const cut = ctx.period.to - (ctx.period.to - ctx.period.from) * ctx.rules.outOfSampleFraction;
  const oos = metricsOf(trades.filter((t) => t.entryTime >= cut));
  const inSample = metricsOf(trades.filter((t) => t.entryTime < cut));
  const width = (ctx.period.to - ctx.period.from) / ctx.rules.walkForwardWindows;
  const windows = Array.from({ length: ctx.rules.walkForwardWindows }, (_, k) => {
    const from = ctx.period.from + k * width;
    const w = trades.filter((t) => t.entryTime >= from && t.entryTime < from + width);
    return { from: new Date(from).toISOString(), to: new Date(from + width).toISOString(), trades: w.length, netPnl: Math.round(w.reduce((s, t) => s + t.netPnl, 0)), avgNetR: w.length ? Math.round((1000 * w.reduce((s, t) => s + t.netR, 0)) / w.length) / 1000 : null };
  });
  const traded = windows.filter((w) => w.trades > 0);
  const profitableWindowsPct = traded.length ? (100 * traded.filter((w) => w.netPnl > 0).length) / traded.length : null;
  const decision = validationStateOf({ all, outOfSample: oos, profitableWindowsPct, coveragePct, paper: ctx.paper, rules: ctx.req, enabled: ctx.enabled, degradation: ctx.degradation ?? null });
  const cohortLabel = `${agg.strategyId} v${agg.strategyVersion} · ${agg.profile} · ${side} · ${ctx.instruments} instruments`;
  const periodLabel = `${new Date(ctx.period.from).toISOString().slice(0, 10)} → ${new Date(ctx.period.to).toISOString().slice(0, 10)}`;
  const reliability = reliabilityBreakdown({
    all, outOfSample: oos, profitableWindowsPct, windowsTraded: traded.length, coveragePct, paper: ctx.paper, minimumTrades: ctx.req.minimumTrades,
    minimumPaperTrades: ctx.req.minimumPaperTrades, maxDrawdownPct: ctx.req.maxDrawdownPct, referenceCapital: ctx.req.referenceCapital, cohort: cohortLabel, period: periodLabel, strategyVersion: agg.strategyVersion,
  }, ctx.reliability);
  const minCohort = ctx.req.minimumCohortSample ?? 30;
  const cohorts = cohortsOf(trades, COHORT_DIMENSIONS, minCohort);
  // Sensitivity: the same trades with fill-bar target exits treated as unknown (excluded) - a robustness check only.
  const strict = own.filter((x) => !x.trade.targetOnFillBar).map((x) => toEvalTrade(x, agg.profile));
  const levels = {
    overall: cohortRow("strategy", `${agg.strategyId} (all profiles, both directions)`, ctx.overall, minCohort),
    profile: cohortRow("profile", `${agg.strategyId} · ${agg.profile} (both directions)`, agg.tagged.map((x) => toEvalTrade(x, agg.profile)), minCohort),
    decision: cohortRow("decision", cohortLabel, trades, minCohort),
    fallbackPolicy: "NONE - an insufficient decision cohort is INSUFFICIENT_DATA; narrower cohorts are information only",
  };
  return {
    profile: agg.profile, strategyId: agg.strategyId, strategyVersion: agg.strategyVersion, side,
    status: decision.status, evidenceStatus: decision.evidenceStatus, reliability: reliability.score, reliabilityMax: reliability.maxAvailable, reliabilityComplete: reliability.complete,
    components: reliability,
    metrics: { all, inSample, outOfSample: oos, excludingAmbiguous: metricsOf(trades, { ambiguous: "EXCLUDED", issued }), excludingFillBarTargets: metricsOf(strict, { issued }), windows, profitableWindowsPct, coveragePct, issued, dataUnavailable: unavailable, paper: ctx.paper },
    checks: { decision, rules: ctx.req },
    cohorts: { minimumSample: minCohort, dimensions: cohorts, unavailable: UNAVAILABLE_DIMENSIONS },
    levels,
    failure: failureAnalysis(trades, minCohort),
    excursion: excursionOf(trades),
    exits: exitAnalysisOf(trades),
    audit: ctx.audit,
    period: { from: new Date(ctx.period.from).toISOString(), to: new Date(ctx.period.to).toISOString(), inSampleTo: new Date(cut).toISOString(), instruments: ctx.instruments },
    summaryLine: `${cohortLabel}: ${decision.status} (${decision.summary})`,
  };
}

/** Spec §15-16: predefined variants vs the baseline on chronological train / validation / test periods with a purge gap. */
export function experimentOf(baseline: SimulatedTrade[], candidate: SimulatedTrade[], period: { from: number; to: number }, purgeMs: number) {
  const span = period.to - period.from;
  const trainEnd = period.from + span * 0.5;
  const valEnd = period.from + span * 0.7;
  const slice = (ts: SimulatedTrade[]) => {
    const ev = (xs: SimulatedTrade[]) => metricsOf(xs.map((t) => { const risk = Math.abs(t.entryPrice - t.stop) * t.lotSize * t.lots; return { instrument: t.symbol, side: t.side, entryTime: t.entryTime, exitTime: t.exitTime, grossPnl: t.grossPnl, charges: t.charges, netPnl: t.netPnl, netR: risk > 0 ? t.netPnl / risk : 0, riskRupees: risk, outcome: "VALID" as const, exitReason: t.exitReason, mfeR: t.mfeR, maeR: t.maeR, holdingBars: t.holdingBars, tags: {} }; }));
    // Purge: drop trades whose holding window crosses into the next period, so no information leaks across the split.
    return {
      train: ev(ts.filter((t) => t.entryTime < trainEnd - purgeMs && t.exitTime < trainEnd)),
      validation: ev(ts.filter((t) => t.entryTime >= trainEnd && t.entryTime < valEnd - purgeMs && t.exitTime < valEnd)),
      test: ev(ts.filter((t) => t.entryTime >= valEnd)),
    };
  };
  const b = slice(baseline);
  const c = slice(candidate);
  const better = (k: "train" | "validation") => (c[k].avgNetR ?? -Infinity) > (b[k].avgNetR ?? -Infinity) && (c[k].netExpectancy ?? -Infinity) > (b[k].netExpectancy ?? -Infinity);
  const selected = better("train") && better("validation");
  const testOk = c.test.validTrades >= 30 && (c.test.avgNetR ?? 0) > 0 && (c.test.profitFactor ?? (c.test.profitFactorUndefined ? Infinity : 0)) >= 1.3;
  const conclusion = c.test.validTrades < 30 ? "INSUFFICIENT_DATA"
    : !selected ? "NO_IMPROVEMENT (not better than baseline on train and validation)"
    : testOk ? "RESEARCH_CANDIDATE (better on train + validation, positive on unseen test) - needs paper trading and approval; never auto-deployed"
    : "REJECTED (better on train + validation, failed on unseen test)";
  return {
    periods: { train: [new Date(period.from).toISOString(), new Date(trainEnd).toISOString()], validation: [new Date(trainEnd).toISOString(), new Date(valEnd).toISOString()], test: [new Date(valEnd).toISOString(), new Date(period.to).toISOString()], purgeHours: Math.round(purgeMs / 3_600_000) },
    baseline: b, candidate: c, conclusion,
  };
}
