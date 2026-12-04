import type { Bar } from "../types/futures.types.js";
import type { TradeOutcomeModel } from "../types/radar.types.js";

/**
 * Expected-return estimate for ONE side (BUY or SELL) of ONE contract - research, not a promise.
 *
 * It applies the strategy's historical trade outcomes (in R) to today's plan for that side:
 *   expected net per lot     = p * avgWin - (1 - p) * avgLoss                 (p = historical win rate)
 *   conservative net per lot = pLow * avgWin - (1 - pLow) * avgLoss           (pLow = 95% Wilson lower bound)
 * where avgWin / avgLoss = the strategy's average net winner / loser in R x today's planned net loss at the stop
 * (charges included; historical gap exits are already inside avgLoss). The conservative figure is what ranks
 * opportunities. Overnight gap risk is shown separately as a tail-risk check, not netted twice. Without a backtest
 * history for this strategy + side + style there is no estimate (null) - never a guess.
 */

export interface GapProfile {
  /** 95th percentile of adverse opening gaps (%), from the last `sessions` closed daily bars. */
  p95UpPct: number;
  p95DownPct: number;
  sessions: number;
}

export interface SideExpectancy {
  side: "BUY" | "SELL";
  strategyId: string;
  strategyName: string;
  /** Validation verdict of this strategy + side + style (null = none). */
  verdict: string | null;
  validated: boolean;
  failed: boolean;
  entry: number;
  stopLoss: number;
  target: number;
  /** Planned net loss at the stop for one lot (charges included) = 1R. */
  riskPerLot: number;
  history: { trades: number; winRate: number; winRateLow: number; avgWinR: number; avgLossR: number } | null;
  /** Historical % reaching Target 2 before an exit (the plan's exit target). */
  targetHitRate: number | null;
  avgNetWinPerLot: number | null;
  avgNetLossPerLot: number | null;
  expectedNetPerLot: number | null;
  conservativeNetPerLot: number | null;
  expectedR: number | null;
  conservativeR: number | null;
  /** Typical favourable / adverse move while open (median MFE / MAE x the plan's risk), in price points. */
  expectedMovePts: number | null;
  expectedAdversePts: number | null;
  /** One-lot loss from a 95th-percentile adverse opening gap (overnight styles only). */
  gapRiskPerLot: number | null;
  gapBeyondStop: boolean;
  /** A high / medium-impact event (measured market reaction) inside the holding window, if any. */
  eventInWindow: string | null;
  confidence: "NONE" | "INSUFFICIENT" | "LOW" | "MODERATE";
  notes: string[];
}

/** 95% Wilson score lower bound for a proportion. */
export function wilsonLower(wins: number, n: number, z = 1.96): number {
  if (n <= 0) return 0;
  const p = wins / n;
  const denom = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return Math.max(0, (centre - margin) / denom);
}

/** Adverse opening-gap profile from CLOSED daily bars (null with fewer than 30 sessions). */
export function gapProfile(daily: Bar[], sessions = 120): GapProfile | null {
  const b = daily.slice(-(sessions + 1));
  if (b.length < 31) return null;
  const ups: number[] = [], downs: number[] = [];
  for (let k = 1; k < b.length; k++) {
    const g = ((b[k].open - b[k - 1].close) / b[k - 1].close) * 100;
    ups.push(Math.max(0, g));
    downs.push(Math.max(0, -g));
  }
  const p95 = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length * 0.95)];
  return { p95UpPct: p95(ups), p95DownPct: p95(downs), sessions: ups.length };
}

export function sideExpectancy(i: {
  side: "BUY" | "SELL";
  strategy: { id: string; name: string };
  plan: { referencePrice: number; stopLoss: number; target: number; riskPerLot: number; lotSize: number };
  evidence: { verdict?: string | null; passed: boolean; outcome?: TradeOutcomeModel | null } | null;
  overnight: boolean;
  gap: GapProfile | null;
  eventInWindow: string | null;
}): SideExpectancy {
  const { plan } = i;
  const riskPts = Math.abs(plan.referencePrice - plan.stopLoss);
  const o = i.evidence?.outcome ?? null;
  const n = o ? o.wins + o.losses : 0;
  const notes: string[] = [];
  const verdict = i.evidence?.verdict ?? null;
  let history: SideExpectancy["history"] = null;
  let exp: number | null = null, cons: number | null = null, win: number | null = null, loss: number | null = null;
  if (o && n > 0) {
    const p = o.wins / n, pLow = wilsonLower(o.wins, n);
    history = { trades: n, winRate: p * 100, winRateLow: pLow * 100, avgWinR: o.avgWinR, avgLossR: o.avgLossR };
    win = o.avgWinR * plan.riskPerLot;
    loss = o.avgLossR * plan.riskPerLot;
    exp = p * win - (1 - p) * loss;
    cons = pLow * win - (1 - pLow) * loss;
  } else notes.push("No backtest history for this strategy, side and style - no estimate");
  const adversePct = i.gap ? (i.side === "BUY" ? i.gap.p95DownPct : i.gap.p95UpPct) : null;
  const gapRisk = i.overnight && adversePct !== null ? (adversePct / 100) * plan.referencePrice * plan.lotSize : null;
  const gapBeyondStop = i.overnight && adversePct !== null && (adversePct / 100) * plan.referencePrice > riskPts;
  if (gapBeyondStop) notes.push(`A 95th-percentile overnight gap (${adversePct!.toFixed(2)}%) would jump past the stop`);
  if (i.eventInWindow) notes.push(`Event in the holding window: ${i.eventInWindow}`);
  if (n > 0 && n < 30) notes.push(`Only ${n} past trades - too few to rely on`);
  const r1 = (v: number | null) => (v === null ? null : Math.round(v));
  const r3 = (v: number | null) => (v === null ? null : Math.round(v * 1000) / 1000);
  return {
    side: i.side, strategyId: i.strategy.id, strategyName: i.strategy.name, verdict,
    validated: !!i.evidence?.passed, failed: verdict === "FAILED",
    entry: plan.referencePrice, stopLoss: plan.stopLoss, target: plan.target, riskPerLot: Math.round(plan.riskPerLot),
    history, targetHitRate: o?.t2HitRate ?? null,
    avgNetWinPerLot: r1(win), avgNetLossPerLot: r1(loss), expectedNetPerLot: r1(exp), conservativeNetPerLot: r1(cons),
    expectedR: r3(exp === null ? null : exp / plan.riskPerLot), conservativeR: r3(cons === null ? null : cons / plan.riskPerLot),
    expectedMovePts: o?.mfeMedianR != null ? Math.round(o.mfeMedianR * riskPts * 100) / 100 : null,
    expectedAdversePts: o?.maeMedianR != null ? Math.round(o.maeMedianR * riskPts * 100) / 100 : null,
    gapRiskPerLot: r1(gapRisk), gapBeyondStop, eventInWindow: i.eventInWindow,
    confidence: n === 0 ? "NONE" : n < 30 ? "INSUFFICIENT" : n < 100 ? "LOW" : "MODERATE",
    notes,
  };
}

/** Holding window (hours) whose events count for a style: intraday = rest of session, swing ~3 days, positional ~10. */
export const HOLDING_HOURS: Record<string, number> = { INTRADAY: 6, SWING: 72, POSITIONAL: 240 };
