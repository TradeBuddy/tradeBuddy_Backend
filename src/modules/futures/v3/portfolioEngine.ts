import type {
  PortfolioCapitalId,
  PortfolioStrategyId,
  RankingMethodId,
  V3TradeRecord,
} from "./types.js";

const IST = 19_800_000;
const istDate = (t: number) => new Date(t + IST).toISOString().slice(0, 10);
function isoWeekKey(t: number): string {
  const d = new Date(t + IST);
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

export const PORTFOLIO_CAPITALS: Array<{ id: PortfolioCapitalId; label: string; capital: number }> = [
  { id: "P01", label: "₹1 lakh", capital: 100_000 },
  { id: "P02", label: "₹2 lakh", capital: 200_000 },
  { id: "P03", label: "₹5 lakh", capital: 500_000 },
  { id: "P04", label: "₹10 lakh", capital: 1_000_000 },
  { id: "P05", label: "₹25 lakh", capital: 2_500_000 },
  { id: "P06", label: "₹50 lakh", capital: 5_000_000 },
  { id: "P07", label: "₹1 crore", capital: 10_000_000 },
];

export interface PortfolioConstraints {
  riskPerTradePct: number; // 0.25%
  maxLotsPerPosition: number; // 1
  maxOpenPositions: number; // 3
  maxMarginUtilizationPct: number; // 50%
  estimatedMarginPctOfNotional: number; // 20% NRML futures margin proxy
  dailyLossLimitPct: number; // 1%
  weeklyLossLimitPct: number; // 2.5%
}

export const DEFAULT_PORTFOLIO_CONSTRAINTS: PortfolioConstraints = {
  riskPerTradePct: 0.25,
  maxLotsPerPosition: 1,
  maxOpenPositions: 3,
  maxMarginUtilizationPct: 50,
  estimatedMarginPctOfNotional: 20,
  dailyLossLimitPct: 1.0,
  weeklyLossLimitPct: 2.5,
};

export interface PortfolioRejectionBreakdown {
  INSUFFICIENT_CAPITAL: number;
  MARGIN_LIMIT: number;
  MAX_OPEN_POSITIONS: number;
  CORRELATED_INSTRUMENT: number;
  CORRELATED_SECTOR: number;
  DAILY_LOSS_LIMIT: number;
  WEEKLY_LOSS_LIMIT: number;
}

export interface PortfolioSimulationResult {
  capitalId: PortfolioCapitalId;
  capitalLabel: string;
  startingCapital: number;
  endingCapital: number;
  strategyCombo: PortfolioStrategyId;
  rankingMethod: RankingMethodId;
  eligibleTrades: number;
  takenTrades: number;
  rejectedTrades: number;
  rejections: PortfolioRejectionBreakdown;
  wins: number;
  losses: number;
  winRatePct: number | null;
  netPnl: number;
  returnPct: number;
  maxDrawdown: number;
  maxDrawdownPct: number;
  profitFactor: number | null;
  totalCharges: number;
}

function causalExpectedR(
  trade: V3TradeRecord,
  closedHistory: V3TradeRecord[]
): number {
  const prior = closedHistory.filter(
    (h) => h.strategyId === trade.strategyId && h.profile === trade.profile && h.side === trade.side && h.rMultiple !== null
  );
  if (prior.length < 10) return trade.confidence / 100 - 0.5;
  return prior.reduce((s, h) => s + (h.rMultiple ?? 0), 0) / prior.length;
}

function rankScore(
  trade: V3TradeRecord,
  method: RankingMethodId,
  closedHistory: V3TradeRecord[]
): number {
  if (method === "TECH_SCORE") return trade.confidence;
  if (method === "HISTORICAL_EXPECTANCY") return causalExpectedR(trade, closedHistory);
  const liq = trade.quality.liquidity ?? 50;
  const costPenalty = trade.quality.transactionCostImpact ?? 0.2;
  const rr = trade.entryPrice && trade.stopLoss
    ? Math.abs(trade.target2 - trade.entryPrice) / Math.max(0.01, Math.abs(trade.entryPrice - trade.stopLoss))
    : 1.5;
  return (rr * (liq / 100)) / Math.max(0.05, costPenalty);
}

/**
 * Portfolio-level simulation under strict capital, margin, correlation, and loss limits (V3 §9-§11).
 * Only COMPLETED trades with valid entry/exit prices are simulated; open trades remain excluded from realised metrics.
 */
export function simulatePortfolioV3(
  candidates: V3TradeRecord[],
  startingCapital: number,
  capitalId: PortfolioCapitalId,
  capitalLabel: string,
  strategyCombo: PortfolioStrategyId,
  rankingMethod: RankingMethodId,
  constraints: PortfolioConstraints = DEFAULT_PORTFOLIO_CONSTRAINTS
): PortfolioSimulationResult {
  const completed = candidates
    .filter((t) => t.lifecycle === "COMPLETED" && t.entryTime !== null && t.exitTime !== null && t.entryPrice !== null)
    .sort((a, b) => (a.entryTime! - b.entryTime!) || b.confidence - a.confidence);

  const rejections: PortfolioRejectionBreakdown = {
    INSUFFICIENT_CAPITAL: 0,
    MARGIN_LIMIT: 0,
    MAX_OPEN_POSITIONS: 0,
    CORRELATED_INSTRUMENT: 0,
    CORRELATED_SECTOR: 0,
    DAILY_LOSS_LIMIT: 0,
    WEEKLY_LOSS_LIMIT: 0,
  };

  let equity = startingCapital;
  let peak = startingCapital;
  let maxDd = 0;
  let wins = 0;
  let losses = 0;
  let winNet = 0;
  let lossNet = 0;
  let totalCharges = 0;
  let takenTrades = 0;

  const openPositions: V3TradeRecord[] = [];
  const closedHistory: V3TradeRecord[] = [];
  const dailyPnl = new Map<string, number>();
  const weeklyPnl = new Map<string, number>();

  const settleUpTo = (t: number) => {
    for (let i = openPositions.length - 1; i >= 0; i--) {
      const pos = openPositions[i];
      if (pos.exitTime! <= t) {
        openPositions.splice(i, 1);
        closedHistory.push(pos);
        equity += pos.realisedPnl;
        totalCharges += pos.costs.totalCharges;
        if (pos.realisedPnl > 0) { wins++; winNet += pos.realisedPnl; }
        else if (pos.realisedPnl < 0) { losses++; lossNet += Math.abs(pos.realisedPnl); }
        const dKey = istDate(pos.exitTime!);
        const wKey = isoWeekKey(pos.exitTime!);
        dailyPnl.set(dKey, (dailyPnl.get(dKey) ?? 0) + pos.realisedPnl);
        weeklyPnl.set(wKey, (weeklyPnl.get(wKey) ?? 0) + pos.realisedPnl);
        peak = Math.max(peak, equity);
        maxDd = Math.max(maxDd, peak - equity);
      }
    }
  };

  // Group simultaneous entries by timestamp so ranking method actually decides priority
  let idx = 0;
  while (idx < completed.length) {
    const t = completed[idx].entryTime!;
    settleUpTo(t);
    const batch: V3TradeRecord[] = [];
    while (idx < completed.length && completed[idx].entryTime === t) {
      batch.push(completed[idx]);
      idx++;
    }
    batch.sort((a, b) => rankScore(b, rankingMethod, closedHistory) - rankScore(a, rankingMethod, closedHistory));

    for (const cand of batch) {
      const dKey = istDate(t);
      const wKey = isoWeekKey(t);
      const dLoss = dailyPnl.get(dKey) ?? 0;
      const wLoss = weeklyPnl.get(wKey) ?? 0;

      if (dLoss <= -(equity * constraints.dailyLossLimitPct) / 100) {
        rejections.DAILY_LOSS_LIMIT++;
        continue;
      }
      if (wLoss <= -(equity * constraints.weeklyLossLimitPct) / 100) {
        rejections.WEEKLY_LOSS_LIMIT++;
        continue;
      }
      if (openPositions.length >= constraints.maxOpenPositions) {
        rejections.MAX_OPEN_POSITIONS++;
        continue;
      }
      if (openPositions.some((p) => p.symbol === cand.symbol)) {
        rejections.CORRELATED_INSTRUMENT++;
        continue;
      }
      if (cand.sector && openPositions.some((p) => p.sector === cand.sector && p.side === cand.side)) {
        rejections.CORRELATED_SECTOR++;
        continue;
      }

      const riskBudget = (equity * constraints.riskPerTradePct) / 100;
      const oneLotRisk = Math.abs(cand.entryPrice! - cand.stopLoss) * cand.lotSize;
      if (oneLotRisk > riskBudget) {
        rejections.INSUFFICIENT_CAPITAL++;
        continue;
      }

      const candMargin = (cand.entryPrice! * cand.lotSize * constraints.estimatedMarginPctOfNotional) / 100;
      const usedMargin = openPositions.reduce(
        (s, p) => s + ((p.entryPrice! * p.lotSize * constraints.estimatedMarginPctOfNotional) / 100),
        0
      );
      if (usedMargin + candMargin > (equity * constraints.maxMarginUtilizationPct) / 100) {
        rejections.MARGIN_LIMIT++;
        continue;
      }

      openPositions.push(cand);
      takenTrades++;
    }
  }

  settleUpTo(Number.MAX_SAFE_INTEGER);
  const netPnl = Math.round(equity - startingCapital);
  const rejectedTrades = completed.length - takenTrades;

  return {
    capitalId,
    capitalLabel,
    startingCapital,
    endingCapital: Math.round(equity),
    strategyCombo,
    rankingMethod,
    eligibleTrades: completed.length,
    takenTrades,
    rejectedTrades,
    rejections,
    wins,
    losses,
    winRatePct: takenTrades > 0 ? Math.round((wins / takenTrades) * 1000) / 10 : null,
    netPnl,
    returnPct: Math.round(((equity - startingCapital) / startingCapital) * 10_000) / 100,
    maxDrawdown: Math.round(maxDd),
    maxDrawdownPct: Math.round((maxDd / startingCapital) * 10_000) / 100,
    profitFactor: lossNet > 0 ? Math.round((winNet / lossNet) * 100) / 100 : null,
    totalCharges: Math.round(totalCharges),
  };
}

export function filterCohortForPortfolioStrategy(
  allTrades: V3TradeRecord[],
  combo: PortfolioStrategyId
): V3TradeRecord[] {
  switch (combo) {
    case "PORT-01":
    case "PORT-07":
    case "PORT-08":
      return allTrades;
    case "PORT-02":
      return allTrades.filter(
        (t) => t.profile === "SWING" && t.side === "BUY" && ["FUT-02", "FUT-10", "FUT-11", "FUT-14"].includes(t.strategyId)
      );
    case "PORT-03":
      return allTrades.filter((t) => ["FUT-02", "FUT-16"].includes(t.strategyId));
    case "PORT-04":
      return allTrades.filter((t) => ["FUT-04", "FUT-05", "FUT-08", "FUT-09", "FUT-11"].includes(t.strategyId));
    case "PORT-05":
      return allTrades.filter((t) => ["FUT-01", "FUT-10"].includes(t.strategyId));
    case "PORT-06":
      return allTrades;
  }
}
