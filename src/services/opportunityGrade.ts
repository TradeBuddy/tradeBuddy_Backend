import type { ConfidenceLevel } from "./reasonCodes.js";
import type { ConfidenceLevelsDto } from "./strategyGates.js";
import type { ExpectedEdgeDto } from "./opportunityRanking.js";
import type { PayoffDto, StrategyLegDto } from "../models/strategy.model.js";

/**
 * The High / Medium / Low grade of an opportunity, from five measurable
 * factors - market direction, risk/reward, model confidence, liquidity and
 * expected profit after costs. Each factor says why it scored what it did.
 * A grade is a summary of model estimates, never a probability or promise.
 */

export type GradeFactorKey = "direction" | "riskReward" | "confidence" | "liquidity" | "expectedProfit";

export interface GradeFactor {
  key: GradeFactorKey;
  name: string;
  level: ConfidenceLevel;
  detail: string;
}

export interface OpportunityGradeDto {
  level: ConfidenceLevel;
  /** 0-10: two points per HIGH factor, one per MEDIUM. */
  points: number;
  factors: GradeFactor[];
  /** Why the grade is capped below what the points alone would give, if it is. */
  cap: string | null;
  summary: string;
}

const POINTS: Record<ConfidenceLevel, number> = { HIGH: 2, MEDIUM: 1, LOW: 0 };
/** A maximum profit beyond this multiple of the maximum loss is theoretical (a bought option's far tail). */
const THEORETICAL_MAX_MULTIPLE = 10;
const pct = (value: number) => `${Math.round(value * 10) / 10}%`;

export interface GradeInput {
  levels: ConfidenceLevelsDto;
  payoff: Pick<PayoffDto, "maxProfit" | "maxLoss" | "netMaxProfit" | "netMaxLoss" | "riskRewardRatio" | "probabilityOfProfit">;
  expectedEdge: Pick<ExpectedEdgeDto, "netEdge" | "edgePerRisk"> | null;
  legs: Array<Pick<StrategyLegDto, "optionType" | "bid" | "ask">>;
  dataQualityStatus?: string | null;
}

/** Widest bid/ask spread of the option legs, % of mid; null when a leg has no two-sided quote. */
export function worstSpreadPercent(legs: GradeInput["legs"]): number | null {
  let worst = 0;
  for (const leg of legs) {
    if (leg.optionType === "EQ") continue;
    if (leg.bid === null || leg.ask === null || !(leg.bid > 0) || leg.ask < leg.bid) return null;
    worst = Math.max(worst, ((leg.ask - leg.bid) / ((leg.ask + leg.bid) / 2)) * 100);
  }
  return worst;
}

export function opportunityGrade(input: GradeInput): OpportunityGradeDto {
  const factors: GradeFactor[] = [];

  // 1. Direction - prediction and trend agreeing with the structure's lean (already blended in levels.direction).
  factors.push({ key: "direction", name: "Market direction", level: input.levels.direction, detail: `Prediction and trend ${input.levels.direction === "HIGH" ? "agree with" : input.levels.direction === "MEDIUM" ? "partly support" : "do not support"} this structure` });

  // 2. Risk/reward, weighted by the chance of each outcome so credit spreads (small reward, high hit rate) are judged fairly.
  const maxProfit = input.payoff.netMaxProfit ?? input.payoff.maxProfit;
  const maxLoss = input.payoff.netMaxLoss ?? input.payoff.maxLoss;
  const pop = typeof input.payoff.probabilityOfProfit === "number" ? input.payoff.probabilityOfProfit / 100 : null;
  let riskReward: GradeFactor;
  if (maxLoss === null) {
    riskReward = { key: "riskReward", name: "Risk / reward", level: "LOW", detail: "Unlimited loss side" };
  } else if (maxProfit === null || (maxLoss > 0 && maxProfit > THEORETICAL_MAX_MULTIPLE * maxLoss)) {
    // A bought option's maximum is the stock running away (or going to zero) - a bound, not a likely outcome.
    // Judging on it made every long call and put "strong risk/reward"; the model's expected profit per unit of
    // risk is the realistic measure.
    const edgePerRisk = input.expectedEdge && input.expectedEdge.netEdge > 0 ? input.expectedEdge.edgePerRisk : null;
    riskReward = {
      key: "riskReward",
      name: "Risk / reward",
      level: edgePerRisk === null ? "LOW" : edgePerRisk >= 0.15 ? "HIGH" : edgePerRisk >= 0.05 ? "MEDIUM" : "LOW",
      detail: `Open-ended upside - judged on the model's expected profit (${edgePerRisk === null ? "none after costs" : `${pct(edgePerRisk * 100)} of the risk`}), not the theoretical maximum`,
    };
  } else if (pop !== null && pop > 0 && pop < 1 && maxLoss > 0) {
    const weighted = (pop * maxProfit) / ((1 - pop) * maxLoss);
    riskReward = { key: "riskReward", name: "Risk / reward", level: weighted >= 1.3 ? "HIGH" : weighted >= 0.9 ? "MEDIUM" : "LOW", detail: `Reward ${Math.round((maxProfit / maxLoss) * 100) / 100}x risk at a ${Math.round(pop * 100)}% model chance of profit (weighted ${Math.round(weighted * 100) / 100})` };
  } else {
    const rr = input.payoff.riskRewardRatio ?? (maxLoss > 0 ? maxProfit / maxLoss : null);
    riskReward = { key: "riskReward", name: "Risk / reward", level: rr === null ? "LOW" : rr >= 1.5 ? "HIGH" : rr >= 0.8 ? "MEDIUM" : "LOW", detail: rr === null ? "Not measurable" : `Reward ${Math.round(rr * 100) / 100}x risk (no probability estimate)` };
  }
  factors.push(riskReward);

  // 3. Confidence - the model's overall level across direction, volatility and execution.
  factors.push({ key: "confidence", name: "Model confidence", level: input.levels.overall, detail: `Direction ${input.levels.direction.toLowerCase()}, volatility ${input.levels.volatility.toLowerCase()}, execution ${input.levels.execution.toLowerCase()}` });

  // 4. Liquidity - the weaker of execution quality and the widest leg spread; poor data is never liquid.
  const spread = worstSpreadPercent(input.legs);
  const spreadLevel: ConfidenceLevel = spread === null ? "LOW" : spread <= 3 ? "HIGH" : spread <= 8 ? "MEDIUM" : "LOW";
  const order: ConfidenceLevel[] = ["LOW", "MEDIUM", "HIGH"];
  let liquidity = order[Math.min(order.indexOf(spreadLevel), order.indexOf(input.levels.execution))];
  if (input.dataQualityStatus === "POOR" || input.dataQualityStatus === "STALE") liquidity = "LOW";
  factors.push({ key: "liquidity", name: "Liquidity", level: liquidity, detail: spread === null ? "A leg has no two-sided quote" : `Widest leg spread ${pct(spread)}, execution ${input.levels.execution.toLowerCase()}${input.dataQualityStatus && input.dataQualityStatus !== "GOOD" ? `, data ${input.dataQualityStatus.toLowerCase()}` : ""}` });

  // 5. Expected profit after costs, per unit of risk (the radar's ranking key).
  const edge = input.expectedEdge;
  const expectedProfit: GradeFactor =
    !edge || !(edge.netEdge > 0)
      ? { key: "expectedProfit", name: "Expected profit", level: "LOW", detail: edge ? `No positive expected edge after costs (₹${Math.round(edge.netEdge)})` : "Not estimated" }
      : { key: "expectedProfit", name: "Expected profit", level: edge.edgePerRisk >= 0.15 ? "HIGH" : edge.edgePerRisk >= 0.05 ? "MEDIUM" : "LOW", detail: `₹${Math.round(edge.netEdge).toLocaleString("en-IN")} after costs, ${pct(edge.edgePerRisk * 100)} of the risk (model estimate)` };
  factors.push(expectedProfit);

  const points = factors.reduce((sum, factor) => sum + POINTS[factor.level], 0);
  let level: ConfidenceLevel = points >= 8 ? "HIGH" : points >= 5 ? "MEDIUM" : "LOW";
  let cap: string | null = null;
  const lows = factors.filter((factor) => factor.level === "LOW");
  if (lows.length >= 2) {
    if (level !== "LOW") cap = `${lows.map((f) => f.name.toLowerCase()).join(" and ")} are weak`;
    level = "LOW";
  } else if (level === "HIGH" && (expectedProfit.level === "LOW" || liquidity === "LOW" || riskReward.level === "LOW")) {
    level = "MEDIUM";
    cap = `${lows[0]?.name ?? "A factor"} is weak - a setup can't be High with that`;
  }
  const strong = factors.filter((factor) => factor.level === "HIGH").map((factor) => factor.name.toLowerCase());
  const summary = `${level.charAt(0)}${level.slice(1).toLowerCase()}: ${strong.length ? `strong ${strong.join(", ")}` : "no factor is strong"}${lows.length ? `; weak ${lows.map((f) => f.name.toLowerCase()).join(", ")}` : ""}.`;
  return { level, points, factors, cap, summary };
}

/**
 * "Ready" means worth taking. A Low-grade setup (most often too little reward for the risk, or no real expected
 * profit) stays listed and lockable, but is held at Watch - never Ready - with the reason said plainly.
 */
export function lowGradeHold(grade: Pick<OpportunityGradeDto, "level" | "factors">): string | null {
  if (grade.level !== "LOW") return null;
  const weak = grade.factors.filter((factor) => factor.level === "LOW").map((factor) => factor.name.toLowerCase());
  return `Low grade${weak.length ? ` (weak ${weak.join(", ")})` : ""} - watch only, not offered as Ready`;
}
