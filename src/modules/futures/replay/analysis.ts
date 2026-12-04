import { computeMetrics, type BacktestTrade } from "../calculations/backtestMetrics.js";
import type { Recommendation, SimulatedTrade } from "./simulate.js";

/**
 * Metrics, validation verdicts and the profit / loss reason analysis for replayed trades.
 * Observed evidence (what the data shows about a trade) is kept separate from the possible explanation drawn from it;
 * a trade with no qualifying evidence is UNCLASSIFIED.
 */

export interface ValidationRules {
  minimumTrades: number;
  minimumProfitFactor: number;
  minimumExpectancyR: number;
  minimumProfitableWindowsPct: number;
  walkForwardWindows: number;
  /** Fraction of the period at the end kept untouched as the out-of-sample set. */
  outOfSampleFraction: number;
  /** Max drawdown allowed, as a % of the reference capital. */
  maxDrawdownPct: number;
  referenceCapital: number;
}

export const DEFAULT_RULES: ValidationRules = {
  minimumTrades: 100, minimumProfitFactor: 1.3, minimumExpectancyR: 0.1, minimumProfitableWindowsPct: 70,
  walkForwardWindows: 6, outOfSampleFraction: 0.3, maxDrawdownPct: 25, referenceCapital: 500_000,
};

export type ValidationStatus = "VALIDATED" | "CONDITIONALLY_VALIDATED" | "WATCH" | "FAILED" | "INSUFFICIENT_TRADES" | "INSUFFICIENT_DATA" | "NOT_IMPLEMENTED";

export function asBacktestTrades(ts: SimulatedTrade[]): BacktestTrade[] {
  return ts.map((t) => ({
    symbol: t.symbol, strategyId: t.strategyId, side: t.side, entryTime: t.entryTime, entryPrice: t.entryPrice, exitTime: t.exitTime, exitPrice: t.exitPrice,
    exitReason: (["TARGET", "STOP", "AMBIGUOUS_STOP", "TIME", "SESSION_END", "END_OF_DATA"].includes(t.exitReason) ? t.exitReason : "TIME") as BacktestTrade["exitReason"],
    lotSize: t.lotSize, lots: t.lots, grossPnl: t.grossPnl, charges: t.charges, netPnl: t.netPnl, rMultiple: t.rMultiple, holdingBars: t.holdingBars, mfeR: t.mfeR, maeR: t.maeR,
  }));
}

export interface Summary {
  trades: number;
  wins: number;
  losses: number;
  breakEven: number;
  winRate: number | null;
  grossProfit: number;
  grossLoss: number;
  grossPnl: number;
  charges: number;
  netPnl: number;
  profitFactor: number | null;
  expectancy: number | null;
  expectancyR: number | null;
  expectancyRInterval: [number, number] | null;
  maxDrawdown: number;
  maxConsecutiveLosses: number;
  sharpePerTrade: number | null;
  sortinoPerTrade: number | null;
  averageHoldingBars: number | null;
  averageMfeR: number | null;
  averageMaeR: number | null;
  bestTrade: number | null;
  worstTrade: number | null;
  grossPositiveNetNegative: number;
  exitReasons: Record<string, number>;
}

export function summarize(ts: SimulatedTrade[], bootstrap = { iterations: 500, block: 5 }): Summary {
  const m = computeMetrics(asBacktestTrades(ts), bootstrap);
  const wins = ts.filter((t) => t.netPnl > 0);
  const losses = ts.filter((t) => t.netPnl < 0);
  const r2 = (v: number) => Math.round(v);
  return {
    trades: ts.length, wins: wins.length, losses: losses.length, breakEven: ts.length - wins.length - losses.length,
    winRate: ts.length ? wins.length / ts.length : null,
    grossProfit: r2(wins.reduce((s, t) => s + t.netPnl, 0)), grossLoss: r2(losses.reduce((s, t) => s + t.netPnl, 0)),
    grossPnl: r2(ts.reduce((s, t) => s + t.grossPnl, 0)), charges: r2(ts.reduce((s, t) => s + t.charges, 0)), netPnl: r2(m.totalNet),
    profitFactor: m.profitFactor, expectancy: m.netExpectancy, expectancyR: m.expectancyR, expectancyRInterval: m.expectancyRInterval,
    maxDrawdown: r2(m.maxDrawdown), maxConsecutiveLosses: m.maxConsecutiveLosses, sharpePerTrade: m.sharpePerTrade, sortinoPerTrade: m.sortinoPerTrade,
    averageHoldingBars: m.averageHoldingBars, averageMfeR: m.averageMfeR, averageMaeR: m.averageMaeR,
    bestTrade: ts.length ? Math.max(...ts.map((t) => t.netPnl)) : null, worstTrade: ts.length ? Math.min(...ts.map((t) => t.netPnl)) : null,
    grossPositiveNetNegative: ts.filter((t) => t.grossPnl > 0 && t.netPnl <= 0).length, exitReasons: m.exitReasons,
  };
}

/**
 * Historical reliability 0-100 (spec §8), separate from the setup score: expectancy 25, profit factor 20, trade count
 * 15, drawdown 10, out-of-sample 15, walk-forward stability 15. Paper-trading results aren't included yet (no history).
 */
export function reliabilityScore(all: Summary, oos: Summary, profitableWindowsPct: number | null, drawdownPct: number): number {
  const clamp = (x: number) => Math.max(0, Math.min(1, x));
  const exp = clamp(((all.expectancyR ?? -1) + 0.1) / 0.4) * 25;
  const pf = clamp(((all.profitFactor ?? 0) - 0.8) / 0.7) * 20;
  const n = clamp(all.trades / 200) * 15;
  const dd = (1 - clamp(drawdownPct / 50)) * 10;
  const o = oos.trades > 0 && oos.netPnl > 0 ? clamp(0.5 + ((oos.profitFactor ?? 1) - 1)) * 15 : 0;
  const wf = clamp((profitableWindowsPct ?? 0) / 100) * 15;
  return all.trades === 0 ? 0 : Math.round(exp + pf + n + dd + o + wf);
}

export interface ValidationResult {
  all: Summary;
  reliability: number;
  status: ValidationStatus;
  reasons: string[];
  inSample: Summary;
  outOfSample: Summary;
  windows: Array<{ from: number; to: number; trades: number; netPnl: number }>;
  profitableWindowsPct: number | null;
  drawdownPct: number;
}

/** Original configuration, judged on the full period, its walk-forward windows and the untouched final slice. */
export function validate(ts: SimulatedTrade[], period: { from: number; to: number }, rules: ValidationRules = DEFAULT_RULES): ValidationResult {
  const cut = period.to - (period.to - period.from) * rules.outOfSampleFraction;
  const all = summarize(ts);
  const inSample = summarize(ts.filter((t) => t.entryTime < cut));
  const outOfSample = summarize(ts.filter((t) => t.entryTime >= cut));
  const width = (period.to - period.from) / rules.walkForwardWindows;
  const windows = Array.from({ length: rules.walkForwardWindows }, (_, k) => {
    const from = period.from + k * width;
    const to = from + width;
    const w = ts.filter((t) => t.entryTime >= from && t.entryTime < to);
    return { from, to, trades: w.length, netPnl: Math.round(w.reduce((s, t) => s + t.netPnl, 0)) };
  });
  const traded = windows.filter((w) => w.trades > 0);
  const profitableWindowsPct = traded.length ? (100 * traded.filter((w) => w.netPnl > 0).length) / traded.length : null;
  const drawdownPct = (100 * all.maxDrawdown) / rules.referenceCapital;
  const reasons: string[] = [];
  const reliability = reliabilityScore(all, outOfSample, profitableWindowsPct, drawdownPct);
  if (ts.length < rules.minimumTrades) return { all, reliability, status: "INSUFFICIENT_TRADES", reasons: [`${ts.length} completed trades - ${rules.minimumTrades} needed`], inSample, outOfSample, windows, profitableWindowsPct, drawdownPct };
  const checks = {
    net: all.netPnl > 0,
    pf: (all.profitFactor ?? 0) >= rules.minimumProfitFactor,
    exp: (all.expectancyR ?? -1) > rules.minimumExpectancyR,
    oos: outOfSample.trades > 0 && outOfSample.netPnl > 0,
    windows: (profitableWindowsPct ?? 0) >= rules.minimumProfitableWindowsPct,
    ci: (all.expectancyRInterval?.[0] ?? -1) > 0,
    dd: drawdownPct <= rules.maxDrawdownPct,
  };
  if (!checks.net) reasons.push(`net P&L ₹${all.netPnl.toLocaleString("en-IN")} after costs`);
  if (!checks.pf) reasons.push(`profit factor ${all.profitFactor ?? "n/a"} below ${rules.minimumProfitFactor}`);
  if (!checks.exp) reasons.push(`expectancy ${all.expectancyR?.toFixed(3) ?? "n/a"}R not above ${rules.minimumExpectancyR}R`);
  if (!checks.oos) reasons.push(`out-of-sample net ₹${outOfSample.netPnl.toLocaleString("en-IN")} over ${outOfSample.trades} trades`);
  if (!checks.windows) reasons.push(`${profitableWindowsPct?.toFixed(0) ?? 0}% of walk-forward windows profitable (needs ${rules.minimumProfitableWindowsPct}%)`);
  if (!checks.ci) reasons.push(`expectancy interval lower bound ${all.expectancyRInterval?.[0]?.toFixed(3) ?? "n/a"}R not above zero`);
  if (!checks.dd) reasons.push(`max drawdown ${drawdownPct.toFixed(1)}% of ₹${(rules.referenceCapital / 100_000).toFixed(0)}L above ${rules.maxDrawdownPct}%`);
  const status: ValidationStatus = Object.values(checks).every(Boolean) ? "VALIDATED"
    : checks.net && checks.pf && checks.exp && checks.oos && (!checks.windows || !checks.ci || !checks.dd) && [checks.windows, checks.ci, checks.dd].filter((x) => !x).length === 1 ? "CONDITIONALLY_VALIDATED"
    : checks.net && checks.oos ? "WATCH"
    : "FAILED";
  return { all, reliability, status, reasons, inSample, outOfSample, windows, profitableWindowsPct, drawdownPct };
}

// --- profit / loss reasons -------------------------------------------------------------------------------------------

export interface TradeReason {
  observed: string[];
  possible: string;
  action: string;
}

/** Evidence-first explanation of one trade. Only facts recorded at the signal or seen in later bars are used. */
export function explainTrade(t: SimulatedTrade, rec: Recommendation, stopAtrMultiple: number | null): TradeReason {
  const s = rec.scan;
  const observed: string[] = [];
  const dirWord = t.side === "BUY" ? "up" : "down";
  observed.push(`Price moved ${t.priceMovePct >= 0 ? "+" : ""}${t.priceMovePct}% in the trade's direction by exit; best ${t.mfeR.toFixed(2)}R, worst ${t.maeR.toFixed(2)}R`);
  const htfAgainst = (t.side === "BUY" && s.higherTimeframe.primary === -1) || (t.side === "SELL" && s.higherTimeframe.primary === 1);
  if (htfAgainst) observed.push("Primary (higher) timeframe trend pointed the other way at the signal");
  if (s.regime === "RANGE_BOUND" || s.regime === "UNCERTAIN") observed.push(`Market regime at the signal: ${s.regime}`);
  if (s.volatilityRegime === "HIGH_VOLATILITY" || s.volatilityRegime === "VOLATILITY_EXPANSION") observed.push(`Volatility regime: ${s.volatilityRegime}`);
  if (s.indicators.rvol !== null && s.indicators.rvol < 1) observed.push(`Relative volume ${s.indicators.rvol} (below average)`);
  if (t.gapThroughStop) observed.push("Exited at a bar's open beyond the stop (gap)");
  if (t.grossPnl > 0 && t.netPnl <= 0) observed.push(`Profitable before costs (₹${t.grossPnl.toFixed(0)}) but charges ₹${t.charges.toFixed(0)} made it a loss`);
  if (stopAtrMultiple !== null) observed.push(`Stop distance ${stopAtrMultiple.toFixed(2)}× ATR`);
  const lossy = t.netPnl <= 0;
  if (lossy && t.mfeR >= 1) observed.push(`Was ${t.mfeR.toFixed(2)}R in profit before reversing to the exit`);
  if (lossy && t.holdingBars <= 2 && (t.exitReason === "STOP" || t.exitReason === "AMBIGUOUS_STOP")) observed.push(`Stopped out within ${t.holdingBars} bar(s)`);
  if (s.indicators.oi === null) observed.push("OI history unavailable - OI confirmation can't be assessed");

  let possible = "UNCLASSIFIED";
  let action = "Collect more trades before drawing a conclusion";
  if (!lossy) {
    if (t.exitReason === "TARGET") { possible = `Correct direction: price moved ${dirWord} to the target`; action = "Keep; confirm it holds out of sample"; }
    else if (t.netPnl > 0) { possible = `Correct direction, exited on ${t.exitReason.toLowerCase().replace("_", " ")} before the target`; action = "Test whether the target is too far for the holding period"; }
  } else if (t.grossPnl > 0) { possible = "Transaction costs: the move was too small to cover charges"; action = "Require a larger expected move per trade / fewer trades"; }
  else if (t.gapThroughStop) { possible = "Overnight / session gap through the stop"; action = "Test smaller overnight exposure or wider stops for holding positions"; }
  else if (t.mfeR >= 1) { possible = "Sudden reversal after a favourable move - target may be too far or no profit protection"; action = "Test break-even / trailing stop or a nearer target"; }
  else if (htfAgainst) { possible = "Conflicting higher-timeframe trend"; action = "Test requiring the primary trend to agree"; }
  else if (t.holdingBars <= 2 && (t.exitReason === "STOP" || t.exitReason === "AMBIGUOUS_STOP")) { possible = stopAtrMultiple !== null && stopAtrMultiple < 1 ? "Stop too tight for normal volatility" : "Late entry - entered after the move, reversed immediately"; action = "Test a confirmation / retest entry or a wider stop"; }
  else if (s.regime === "RANGE_BOUND" || s.regime === "UNCERTAIN") { possible = "Sideways market - the breakout / trend didn't follow through"; action = "Test skipping range-bound regimes"; }
  else if (s.volatilityRegime === "HIGH_VOLATILITY" || s.volatilityRegime === "VOLATILITY_EXPANSION") { possible = "Excessive volatility"; action = "Test skipping high-volatility regimes or sizing down"; }
  else if (t.exitReason === "STOP" || t.exitReason === "AMBIGUOUS_STOP") { possible = `Incorrect direction: price moved against the ${t.side}`; action = "Review the strategy's entry conditions"; }
  else if (t.exitReason === "TIME" || t.exitReason === "SESSION_END" || t.exitReason === "END_OF_DATA") { possible = "No follow-through within the holding period"; action = "Test a shorter holding period / time stop"; }
  return { observed, possible, action };
}

// --- breakdowns ------------------------------------------------------------------------------------------------------

export function groupBy<T>(xs: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) {
    const k = key(x);
    const arr = m.get(k);
    if (arr) arr.push(x);
    else m.set(k, [x]);
  }
  return m;
}

export function confidenceBucket(score: number): string {
  if (score < 50) return "Below 50";
  if (score < 60) return "50-59";
  if (score < 70) return "60-69";
  if (score < 80) return "70-79";
  if (score < 90) return "80-89";
  return "90-100";
}

const IST = 19_800_000;
export function sessionBucket(t: number): string {
  const m = Math.floor(((t + IST) % 86_400_000) / 60_000);
  const slots: Array<[number, number, string]> = [[555, 570, "09:15-09:30"], [570, 630, "09:30-10:30"], [630, 690, "10:30-11:30"], [690, 780, "11:30-13:00"], [780, 870, "13:00-14:30"], [870, 915, "14:30-15:15"], [915, 931, "15:15-15:30"]];
  return slots.find(([a, b]) => m >= a && m < b)?.[2] ?? "outside session";
}

export const istMonth = (t: number) => new Date(t + IST).toISOString().slice(0, 7);
export const istDate = (t: number) => new Date(t + IST).toISOString().slice(0, 10);
export const istTime = (t: number) => new Date(t + IST).toISOString().slice(11, 16);
export const istQuarter = (t: number) => { const d = new Date(t + IST); return `${d.getUTCFullYear()}-Q${Math.floor(d.getUTCMonth() / 3) + 1}`; };

// --- portfolio simulation --------------------------------------------------------------------------------------------

export interface PortfolioConfig { capital: number; riskPct: number; dailyLossPct: number; maxPositions: number }
export interface PortfolioResult extends PortfolioConfig {
  taken: number;
  rejected: { riskTooLarge: number; maxPositions: number; dailyLossLimit: number; capitalExhausted: number };
  netPnl: number;
  endingCapital: number;
  returnPct: number;
  maxDrawdown: number;
  maxDrawdownPct: number;
}

/**
 * Sizes each executed trade (in time order) by the risk budget on current equity; skips what breaks a limit.
 * Margin can't be checked (no historical SPAN margins) - trades are limited by risk budget and position count only.
 * Equity is marked at each trade's exit (realised), not intraday.
 */
export function simulatePortfolio(trades: SimulatedTrade[], cfg: PortfolioConfig): PortfolioResult {
  const sorted = [...trades].sort((a, b) => a.entryTime - b.entryTime);
  let equity = cfg.capital;
  let peak = equity;
  let maxDd = 0;
  const open: Array<{ exit: number; pnl: number }> = [];
  const dayLoss = new Map<string, number>();
  const rejected = { riskTooLarge: 0, maxPositions: 0, dailyLossLimit: 0, capitalExhausted: 0 };
  let taken = 0;
  const settle = (upTo: number) => {
    open.sort((a, b) => a.exit - b.exit);
    while (open.length && open[0].exit <= upTo) {
      const o = open.shift()!;
      equity += o.pnl;
      const d = istDate(o.exit);
      if (o.pnl < 0) dayLoss.set(d, (dayLoss.get(d) ?? 0) - o.pnl);
      peak = Math.max(peak, equity);
      maxDd = Math.max(maxDd, peak - equity);
    }
  };
  for (const t of sorted) {
    settle(t.entryTime);
    if (equity <= 0) { rejected.capitalExhausted++; continue; }
    if (open.length >= cfg.maxPositions) { rejected.maxPositions++; continue; }
    if ((dayLoss.get(istDate(t.entryTime)) ?? 0) >= (equity * cfg.dailyLossPct) / 100) { rejected.dailyLossLimit++; continue; }
    const riskPerLot = Math.abs(t.entryPrice - t.stop) * t.lotSize;
    const lots = Math.floor((equity * cfg.riskPct) / 100 / riskPerLot);
    if (lots < 1) { rejected.riskTooLarge++; continue; }
    taken++;
    open.push({ exit: t.exitTime, pnl: (t.netPnl / t.lots) * lots });
  }
  settle(Number.MAX_SAFE_INTEGER);
  return { ...cfg, taken, rejected, netPnl: Math.round(equity - cfg.capital), endingCapital: Math.round(equity), returnPct: Math.round(((equity - cfg.capital) / cfg.capital) * 10_000) / 100, maxDrawdown: Math.round(maxDd), maxDrawdownPct: Math.round((maxDd / cfg.capital) * 10_000) / 100 };
}
