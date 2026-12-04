import type { FuturesPrediction } from "../types/radar.types.js";
import type { BestRadarRow } from "../bestRadar/bestRadar.rules.js";
import type { V6Opportunity } from "../v6/radarV6.js";
import { capitalView, type CapitalView } from "./capital.js";
import { compositeScore, type RankInput } from "./ranking.js";

/**
 * Futures Radar V7 opportunity view (pure): capital-aware sizing, rank and the V7 READY gate. READY requires ALL of:
 *   valid technical setup, APPROVED statistical evidence, fresh AND liquid market data, an executable quantity (>= 1 lot),
 *   available portfolio capital (margin), acceptable portfolio risk (0.25% risk budget).
 * If any fails the status is never READY. Zero affordable lots -> WATCH (or AVOID) with reason INSUFFICIENT_CAPITAL.
 */

export type V7Status = "READY" | "WATCH" | "EMERGING" | "AVOID" | "INSUFFICIENT_DATA";
export interface V7Opportunity {
  instrument: string; contract: string; direction: string; strategy: string | null;
  entryZone: [number | null, number | null]; stopLoss: number | null; target: number | null; rewardRisk: number | null;
  requiredMarginPerLot: number | null; riskPerLot: number | null; affordableLots: number; minimumCapital: number | null;
  regime: V6Opportunity["regime"]; estimatedCostPerLot: number | null; evidenceStatus: string | null;
  rank: number | null; rankScore: number | null; entryValidUntil: string | null; rejectionReason: string | null;
  capital: CapitalView | null; v7Status: V7Status; readyGate: Array<{ condition: string; passed: boolean; detail: string }>;
}

export function chargesPerLotOf(p: FuturesPrediction): number | null {
  const prof = p.profitability;
  if (prof && typeof prof.chargesAtStop === "number") return prof.chargesAtStop;
  if (p.scenarioPerLot && p.stopLoss !== null && p.entryRange.minimum !== null) {
    const entry = p.entryRange.maximum !== null ? (p.entryRange.minimum + p.entryRange.maximum) / 2 : p.entryRange.minimum;
    const price = Math.abs(entry - p.stopLoss) * p.lotSize;
    const c = Math.abs(p.scenarioPerLot.netLossAtStop) - price;
    return c > 0 ? c : null;
  }
  return null;
}

export function toV7(p: FuturesPrediction, row: BestRadarRow, v6: V6Opportunity, ctx: { capital: number | null; blockedMargin?: number }): V7Opportunity {
  const entry = row.plan.entryMin !== null && row.plan.entryMax !== null ? (row.plan.entryMin + row.plan.entryMax) / 2 : row.plan.entryMin;
  const charges = chargesPerLotOf(p);
  const cap = ctx.capital !== null && entry !== null && row.plan.stopLoss !== null
    ? capitalView({ equity: ctx.capital, blockedMargin: ctx.blockedMargin, segment: p.segment, lotSize: p.lotSize, entry, stop: row.plan.stopLoss, chargesPerLot: charges ?? 0 })
    : null;
  const g6 = (name: string) => v6.readyGate.find((g) => g.condition === name);
  // Technical validity is judged on the rule checks alone - capital is a separate gate (a valid setup the account cannot
  // afford is INSUFFICIENT_CAPITAL, not "no setup").
  const technical = (row.bestStatus === "WATCH" || row.bestStatus === "INSUFFICIENT CAPITAL") &&
    row.checks.filter((c) => ["ENGINE", "PERMISSIONS", "BR-T1", "BR-R1", "BR-A1", "CONFLICT", "STYLE", "SESSION"].includes(c.id)).every((c) => c.result !== "FAIL");
  const approved = v6.evidence?.status === "APPROVED";
  const freshLiquid = g6("Fresh market data")?.passed === true && v6.liquidity === "GOOD";
  const gate = [
    { condition: "Valid technical setup", passed: technical, detail: technical ? "setup passes every frozen best rule" : g6("Valid technical setup")?.detail ?? "-" },
    { condition: "Approved statistical evidence", passed: approved, detail: g6("Approved statistical evidence")?.detail ?? "no evidence record" },
    { condition: "Fresh and liquid market data", passed: freshLiquid, detail: `${g6("Fresh market data")?.detail ?? "-"}; liquidity ${v6.liquidity}` },
    { condition: "Executable position quantity", passed: (cap?.affordableLots ?? 0) >= 1, detail: cap ? `${cap.affordableLots} lot(s) affordable` : "no capital given" },
    { condition: "Available portfolio capital", passed: (cap?.marginLots ?? 0) >= 1, detail: cap ? `margin per lot Rs ${Math.round(cap.marginPerLot).toLocaleString("en-IN")}, available Rs ${Math.round(cap.availableMargin).toLocaleString("en-IN")}` : "no capital given" },
    { condition: "Acceptable portfolio risk", passed: (cap?.riskLots ?? 0) >= 1, detail: cap ? `risk per lot Rs ${Math.round(cap.riskPerLot).toLocaleString("en-IN")} vs budget Rs ${Math.round(cap.riskBudget).toLocaleString("en-IN")}` : "no capital given" },
  ];
  let status: V7Status;
  let rejection: string | null = null;
  if (v6.v6Status === "INSUFFICIENT_DATA") { status = "INSUFFICIENT_DATA"; rejection = "INSUFFICIENT_DATA"; }
  else if (gate.every((x) => x.passed)) status = "READY";
  else {
    status = v6.v6Status === "READY" ? "WATCH" : v6.v6Status;
    if (technical && cap && cap.affordableLots < 1) { rejection = "INSUFFICIENT_CAPITAL"; if (status !== "AVOID") status = "WATCH"; }
    else rejection = gate.find((x) => !x.passed)?.condition ?? null;
  }
  return {
    instrument: row.instrument, contract: row.contract, direction: row.direction, strategy: row.primaryStrategy, entryZone: v6.entryZone, stopLoss: v6.stopLoss, target: v6.target,
    rewardRisk: v6.rewardRisk, requiredMarginPerLot: cap?.marginPerLot ?? null, riskPerLot: cap?.riskPerLot ?? null, affordableLots: cap?.affordableLots ?? 0,
    minimumCapital: cap?.minimumCapital ?? null, regime: v6.regime, estimatedCostPerLot: charges === null ? null : charges + (cap?.slippagePerLot ?? 0), evidenceStatus: v6.evidence?.status ?? null,
    rank: null, rankScore: null, entryValidUntil: v6.entryValidUntil, rejectionReason: rejection, capital: cap, v7Status: status, readyGate: gate,
  };
}

/** Ranks the eligible opportunities (valid technical setup and >= 1 affordable lot, or no capital given) by the frozen composite. */
export function rankOpportunities(items: Array<{ v6: V6Opportunity; v7: V7Opportunity; time: number }>): void {
  const eligible = items.filter((x) => x.v7.readyGate[0].passed && (x.v7.capital === null || x.v7.affordableLots >= 1));
  const inputs: Array<RankInput & { ref: (typeof items)[number] }> = eligible.map((x, i) => ({
    ref: x, id: String(i), expectancyR: x.v6.evidence?.expectancyR ?? null, sample: x.v6.evidence?.sample ?? 0, costR: x.v7.capital && x.v7.capital.priceRiskPerLot > 0 ? (x.v7.capital.chargesPerLot + x.v7.capital.slippagePerLot) / x.v7.capital.priceRiskPerLot : 0,
    rewardRisk: x.v7.rewardRisk, regimeCompatible: x.v6.regimeCompatible, liquidity: x.v6.liquidity, technicalScore: x.v6.technicalScore, sameSectorOpen: 0, time: x.time,
  }));
  inputs.forEach((x) => { x.ref.v7.rankScore = Math.round(compositeScore(x) * 1000) / 1000; });
  [...inputs].sort((a, b) => (b.ref.v7.rankScore ?? 0) - (a.ref.v7.rankScore ?? 0) || a.time - b.time).forEach((x, i) => { x.ref.v7.rank = i + 1; });
}
