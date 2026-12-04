import type { RadarConfig } from "../configurations/radar.config.js";
import type { CostScenarioId, DetailedCostBreakdown, V3TradeRecord } from "./types.js";

const round2 = (v: number) => Math.round(v * 100) / 100;

/**
 * Detailed Indian Futures transaction cost breakdown (V3 §8).
 * Computes exact brokerage, STT, GST, exchange, stamp duty, SEBI, bid/ask spread, and slippage.
 */
export function computeDetailedCosts(
  side: "BUY" | "SELL",
  rawEntry: number,
  rawExit: number,
  qty: number,
  chargesCfg: RadarConfig["charges"],
  slippageBps: number,
  spreadPct: number
): { entryFill: number; exitFill: number; breakdown: DetailedCostBreakdown } {
  const dir = side === "BUY" ? 1 : -1;
  const slip = slippageBps / 10_000;
  const halfSpread = (spreadPct / 100) / 2;

  const entryFill = round2(rawEntry * (1 + dir * (slip + halfSpread)));
  const exitFill = round2(rawExit * (1 - dir * (slip + halfSpread)));

  const entryTurnover = entryFill * qty;
  const exitTurnover = exitFill * qty;
  const totalTurnover = entryTurnover + exitTurnover;

  const brokerage = round2(chargesCfg.brokeragePerOrder * 2);
  const sellTurnover = side === "BUY" ? exitTurnover : entryTurnover;
  const buyTurnover = side === "BUY" ? entryTurnover : exitTurnover;

  const stt = round2((sellTurnover * chargesCfg.sttSellPercent) / 100);
  const exchangeCharges = round2((totalTurnover * chargesCfg.exchangeTxnPercent) / 100);
  const sebiCharges = round2((totalTurnover * chargesCfg.sebiFeePercent) / 100);
  const stampDuty = round2((buyTurnover * chargesCfg.stampDutyBuyPercent) / 100);
  const gst = round2(((brokerage + exchangeCharges + sebiCharges) * chargesCfg.gstPercent) / 100);

  const totalCharges = round2(brokerage + stt + exchangeCharges + sebiCharges + stampDuty + gst);
  const rawGross = round2(dir * (rawExit - rawEntry) * qty);
  const fillGross = round2(dir * (exitFill - entryFill) * qty);
  const slippageCost = round2((rawEntry + rawExit) * slip * qty);
  const bidAskSpreadCost = round2((rawEntry + rawExit) * halfSpread * qty);
  const netPnl = round2(fillGross - totalCharges);

  return {
    entryFill,
    exitFill,
    breakdown: {
      grossPnl: rawGross,
      brokerage,
      stt,
      gst,
      exchangeCharges,
      stampDuty,
      sebiCharges,
      bidAskSpreadCost,
      slippageCost,
      totalCharges,
      netPnl,
    },
  };
}

export interface CostScenarioSummary {
  scenarioId: CostScenarioId;
  description: string;
  eligibleTrades: number;
  filteredOut: number;
  grossPnl: number;
  totalCharges: number;
  totalSlippageAndSpread: number;
  netPnl: number;
  profitFactor: number | null;
  netExpectancy: number | null;
  avgNetR: number | null;
}

const COST_DESCRIPTIONS: Record<CostScenarioId, string> = {
  "COST-01": "Existing cost assumptions (2 bps slippage, baseline spread)",
  "COST-02": "Additional execution slippage (5 bps slippage)",
  "COST-03": "Wider bid/ask spread (+0.05% spread cost)",
  "COST-04": "Delayed entry (1-bar delay penalty ~0.05% adverse fill)",
  "COST-05": "Lower trade frequency (max 1 trade per symbol per IST day)",
  "COST-06": "Minimum net opportunity value (projected target >= 2.5x total round-trip cost)",
};

/** Evaluates COST-01..COST-06 across completed trades (V3 §8). */
export function evaluateCostScenarios(
  completed: V3TradeRecord[],
  chargesCfg: RadarConfig["charges"]
): CostScenarioSummary[] {
  const istDay = (t: number) => new Date(t + 19_800_000).toISOString().slice(0, 10);
  const scenarios: CostScenarioId[] = ["COST-01", "COST-02", "COST-03", "COST-04", "COST-05", "COST-06"];

  return scenarios.map((id) => {
    const seenSymbolDay = new Set<string>();
    let filteredOut = 0;
    let eligible = 0;
    let grossSum = 0;
    let chargesSum = 0;
    let frictionSum = 0;
    let netSum = 0;
    let winNet = 0;
    let lossNet = 0;
    let rSum = 0;

    for (const t of completed) {
      if (t.entryPrice === null || t.exitPrice === null || t.entryTime === null) continue;
      if (id === "COST-05") {
        const key = `${t.symbol}:${istDay(t.entryTime)}`;
        if (seenSymbolDay.has(key)) {
          filteredOut++;
          continue;
        }
        seenSymbolDay.add(key);
      }

      const baseSpread = t.spreadPct ?? 0.02;
      const slipBps = id === "COST-02" ? 5 : id === "COST-04" ? 7 : 2;
      const spreadPct = id === "COST-03" ? baseSpread + 0.05 : baseSpread;
      const qty = t.lotSize * t.lots;

      const { breakdown } = computeDetailedCosts(t.side, t.entryPrice, t.exitPrice, qty, chargesCfg, slipBps, spreadPct);

      if (id === "COST-06") {
        const estTargetMove = Math.abs(t.target2 - t.entryPrice) * qty;
        const estFriction = breakdown.totalCharges + breakdown.slippageCost + breakdown.bidAskSpreadCost;
        if (estTargetMove < estFriction * 2.5) {
          filteredOut++;
          continue;
        }
      }

      eligible++;
      grossSum += breakdown.grossPnl;
      chargesSum += breakdown.totalCharges;
      frictionSum += breakdown.slippageCost + breakdown.bidAskSpreadCost;
      netSum += breakdown.netPnl;
      if (breakdown.netPnl > 0) winNet += breakdown.netPnl;
      else if (breakdown.netPnl < 0) lossNet += Math.abs(breakdown.netPnl);
      const initRisk = Math.abs(t.entryPrice - t.stopLoss) * qty;
      if (initRisk > 0) rSum += breakdown.netPnl / initRisk;
    }

    return {
      scenarioId: id,
      description: COST_DESCRIPTIONS[id],
      eligibleTrades: eligible,
      filteredOut,
      grossPnl: Math.round(grossSum),
      totalCharges: Math.round(chargesSum),
      totalSlippageAndSpread: Math.round(frictionSum),
      netPnl: Math.round(netSum),
      profitFactor: lossNet > 0 ? Math.round((winNet / lossNet) * 100) / 100 : null,
      netExpectancy: eligible > 0 ? Math.round(netSum / eligible) : null,
      avgNetR: eligible > 0 ? Math.round((rSum / eligible) * 1000) / 1000 : null,
    };
  });
}
