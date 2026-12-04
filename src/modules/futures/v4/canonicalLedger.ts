import type { RadarConfig } from "../configurations/radar.config.js";
import type { Side } from "../strategies/types.js";
import type { CanonicalExecutionAccounting, CanonicalTradeRecord } from "./types.js";

const round2 = (v: number) => Math.round(v * 100) / 100;

/**
 * Canonical Execution Cost Engine (V4.1).
 * Single source of truth:
 *   Gross P&L = Direction-adjusted raw price difference * Quantity
 *   Total Execution Cost = Statutory Charges + Spread Cost + Slippage Cost
 *   Net P&L = Gross P&L - Total Execution Cost
 * Never double-counts spread or slippage.
 */
export function computeCanonicalAccounting(
  side: Side,
  rawEntryPrice: number,
  rawExitPrice: number,
  qty: number,
  chargesCfg: RadarConfig["charges"],
  slippageBps: number,
  spreadPct: number
): CanonicalExecutionAccounting {
  const dir = side === "BUY" ? 1 : -1;
  const slip = slippageBps / 10_000;
  const halfSpread = spreadPct / 100 / 2;

  const entryFillPrice = round2(rawEntryPrice * (1 + dir * (slip + halfSpread)));
  const exitFillPrice = round2(rawExitPrice * (1 - dir * (slip + halfSpread)));

  const entryTurnover = entryFillPrice * qty;
  const exitTurnover = exitFillPrice * qty;
  const totalTurnover = entryTurnover + exitTurnover;

  const brokerage = chargesCfg.brokeragePerOrder * 2;
  const sellTurnover = side === "BUY" ? exitTurnover : entryTurnover;
  const buyTurnover = side === "BUY" ? entryTurnover : exitTurnover;

  const stt = (sellTurnover * chargesCfg.sttSellPercent) / 100;
  const exchangeCharges = (totalTurnover * chargesCfg.exchangeTxnPercent) / 100;
  const sebiCharges = (totalTurnover * chargesCfg.sebiFeePercent) / 100;
  const stampDuty = (buyTurnover * chargesCfg.stampDutyBuyPercent) / 100;
  const gst = ((brokerage + exchangeCharges + sebiCharges) * chargesCfg.gstPercent) / 100;

  const statutoryCharges = round2(brokerage + stt + exchangeCharges + sebiCharges + stampDuty + gst);
  const grossPnl = round2(dir * (rawExitPrice - rawEntryPrice) * qty);
  const spreadCost = round2((rawEntryPrice + rawExitPrice) * halfSpread * qty);
  const slippageCost = round2((rawEntryPrice + rawExitPrice) * slip * qty);
  const totalExecutionCost = round2(statutoryCharges + spreadCost + slippageCost);
  const netPnl = round2(grossPnl - totalExecutionCost);

  return {
    rawEntryPrice: round2(rawEntryPrice),
    rawExitPrice: round2(rawExitPrice),
    entryFillPrice,
    exitFillPrice,
    grossPnl,
    statutoryCharges,
    spreadCost,
    slippageCost,
    totalExecutionCost,
    netPnl,
  };
}

export interface LedgerAuditResult {
  checkedTrades: number;
  grossFormulaFailures: number;
  costSumFailures: number;
  netFormulaFailures: number;
  passed: boolean;
}

/** Reconciles every completed/open trade in the canonical ledger (₹0.50 rounding tolerance). */
export function verifyLedgerAccounting(trades: CanonicalTradeRecord[]): LedgerAuditResult {
  let checked = 0;
  let grossFail = 0;
  let costFail = 0;
  let netFail = 0;

  for (const t of trades) {
    if (t.lifecycle !== "COMPLETED" && t.lifecycle !== "OPEN") continue;
    checked++;
    const dir = t.side === "BUY" ? 1 : -1;
    const qty = t.lotSize * t.lots;
    const a = t.accounting;
    const expGross = round2(dir * (a.rawExitPrice - a.rawEntryPrice) * qty);
    const expCost = round2(a.statutoryCharges + a.spreadCost + a.slippageCost);
    const expNet = round2(a.grossPnl - a.totalExecutionCost);

    if (Math.abs(a.grossPnl - expGross) > 0.5) grossFail++;
    if (Math.abs(a.totalExecutionCost - expCost) > 0.05) costFail++;
    if (Math.abs(a.netPnl - expNet) > 0.05) netFail++;
  }

  return {
    checkedTrades: checked,
    grossFormulaFailures: grossFail,
    costSumFailures: costFail,
    netFormulaFailures: netFail,
    passed: grossFail === 0 && costFail === 0 && netFail === 0,
  };
}

export interface ChronologicalSummary {
  completed: number;
  open: number;
  untriggered: number;
  invalidated: number;
  insufficientData: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  grossPnl: number;
  totalExecutionCost: number;
  statutoryCharges: number;
  spreadAndSlippageCost: number;
  realisedNetPnl: number;
  unrealisedNetPnl: number;
  profitFactor: number | null;
  netExpectancy: number | null;
  avgNetR: number | null;
  maxDrawdown: number;
  avgMfeR: number | null;
  avgMaeR: number | null;
  ambiguousOutcomes: number;
}

/** Always computes drawdown chronologically by exitTime so every report matches. */
export function summarizeCanonicalLedger(trades: CanonicalTradeRecord[]): ChronologicalSummary {
  const completed = trades
    .filter((t) => t.lifecycle === "COMPLETED")
    .sort((a, b) => (a.exitTime ?? 0) - (b.exitTime ?? 0));
  const open = trades.filter((t) => t.lifecycle === "OPEN");
  const untriggered = trades.filter((t) => t.lifecycle === "UNTRIGGERED");
  const invalidated = trades.filter((t) => t.lifecycle === "INVALIDATED");
  const insufficient = trades.filter((t) => t.lifecycle === "INSUFFICIENT_DATA");

  const wins = completed.filter((t) => t.realisedPnl > 0);
  const losses = completed.filter((t) => t.realisedPnl < 0);
  const winSum = wins.reduce((s, t) => s + t.realisedPnl, 0);
  const lossSum = losses.reduce((s, t) => s + Math.abs(t.realisedPnl), 0);

  let eq = 0;
  let peak = 0;
  let maxDd = 0;
  for (const t of completed) {
    eq += t.realisedPnl;
    peak = Math.max(peak, eq);
    maxDd = Math.max(maxDd, peak - eq);
  }

  const n = completed.length;
  const grossPnl = Math.round(completed.reduce((s, t) => s + t.accounting.grossPnl, 0));
  const totalExecutionCost = Math.round(completed.reduce((s, t) => s + t.accounting.totalExecutionCost, 0));
  const statutoryCharges = Math.round(completed.reduce((s, t) => s + t.accounting.statutoryCharges, 0));
  const spreadAndSlippageCost = Math.round(completed.reduce((s, t) => s + t.accounting.spreadCost + t.accounting.slippageCost, 0));
  const realisedNetPnl = Math.round(completed.reduce((s, t) => s + t.realisedPnl, 0));
  const unrealisedNetPnl = Math.round(open.reduce((s, t) => s + t.unrealisedPnl, 0));

  return {
    completed: n,
    open: open.length,
    untriggered: untriggered.length,
    invalidated: invalidated.length,
    insufficientData: insufficient.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: n > 0 ? Math.round((wins.length / n) * 1000) / 10 : null,
    grossPnl,
    totalExecutionCost,
    statutoryCharges,
    spreadAndSlippageCost,
    realisedNetPnl,
    unrealisedNetPnl,
    profitFactor: lossSum > 0 ? Math.round((winSum / lossSum) * 100) / 100 : null,
    netExpectancy: n > 0 ? Math.round(realisedNetPnl / n) : null,
    avgNetR: n > 0 ? Math.round((completed.reduce((s, t) => s + (t.rMultiple ?? 0), 0) / n) * 1000) / 1000 : null,
    maxDrawdown: Math.round(maxDd),
    avgMfeR: n > 0 ? Math.round((completed.reduce((s, t) => s + t.mfeR, 0) / n) * 1000) / 1000 : null,
    avgMaeR: n > 0 ? Math.round((completed.reduce((s, t) => s + t.maeR, 0) / n) * 1000) / 1000 : null,
    ambiguousOutcomes: completed.filter((t) => t.ambiguousBar).length,
  };
}
