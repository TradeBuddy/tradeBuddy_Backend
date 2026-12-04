import { sectorOf } from "./sector.service.js";
import { compareOpportunities } from "./opportunityRanking.js";
import type { AdviceDto, PredictionDto } from "../models/prediction.model.js";
import type { RankedOpportunityDto } from "../models/radar.model.js";
import type { RejectedStrategyDto, ScoreBreakdownDto, ScoredOpportunityDto } from "../models/strategy.model.js";
import { STRATEGY_LABELS, strategyBias } from "./strategyCatalog.js";

export const ADVICE_DISCLAIMER =
  "A conditional estimate from current data, not a guarantee - it is re-validated every scan and invalidated when its conditions break.";

const FACTOR_LABELS: Partial<Record<keyof ScoreBreakdownDto, string>> = {
  liquidity: "liquidity",
  ivPositioning: "IV vs realized volatility",
  riskRewardScore: "risk/reward",
  greeksAlignment: "Greeks fit",
  riskLevelAdjustment: "fit with your risk profile",
  expirySweetSpot: "time to expiry",
  predictionAlignment: "fit with the predicted direction",
  eventRiskPenalty: "event risk",
};

/** The factor where `loser` fell furthest behind `winner` - "why not this one", in one phrase. */
function biggestShortfall(winner: ScoreBreakdownDto, loser: ScoreBreakdownDto): string | null {
  let worst: { label: string; gap: number } | null = null;
  for (const [key, label] of Object.entries(FACTOR_LABELS) as Array<[keyof ScoreBreakdownDto, string]>) {
    const gap = (winner[key] ?? 0) - (loser[key] ?? 0);
    if (gap > 0.5 && (!worst || gap > worst.gap)) worst = { label, gap };
  }
  return worst ? `weaker ${worst.label}` : null;
}

const money = (value: number | null | undefined) => (value === null || value === undefined ? "unlimited" : `₹${Math.round(value).toLocaleString("en-IN")}`);

/**
 * The single best piece of advice for one underlying (rulebook Parts 63-65,
 * 92-93): TRADE only for a READY setup, WATCH for a WATCH setup, otherwise
 * NO_TRADE - with why this strategy, why not every other candidate, what
 * could go wrong and what would invalidate it. NO_TRADE is a first-class
 * answer, not a failure.
 */
export function buildAdvice(
  underlyingSymbol: string,
  prediction: PredictionDto | null,
  opportunities: ScoredOpportunityDto[],
  rejected: RejectedStrategyDto[],
  noOpportunityReason: string | null
): AdviceDto {
  const top = opportunities[0];
  const directionLine = prediction ? `Prediction: ${prediction.summary}` : "No live prediction (market data not live).";

  if (!top || top.status === "EMERGING") {
    return {
      action: "NO_TRADE",
      headline: top
        ? `${underlyingSymbol}: best setup (${STRATEGY_LABELS[top.strategy]}) is still only emerging - no trade yet.`
        : `${underlyingSymbol}: no trade - ${noOpportunityReason ?? "no strategy passed every check"}`,
      strategy: null,
      whyThis: [directionLine],
      whyNotOthers: [
        ...opportunities.map((opp) => ({ strategy: opp.strategy, reason: `Only ${opp.status.toLowerCase()} (score ${opp.score})` })),
        ...rejected,
      ],
      keyRisks: [],
      invalidation: [],
      validUntil: prediction?.validUntil ?? null,
      disclaimer: ADVICE_DISCLAIMER,
    };
  }

  const payoff = top.payoff;
  const worstStress = payoff.stressScenarios?.reduce((worst, scenario) => (scenario.pnl < worst.pnl ? scenario : worst), payoff.stressScenarios[0]);
  const whyThis = [
    directionLine,
    `${STRATEGY_LABELS[top.strategy]} scored ${top.score}` +
      (top.confidence ? ` (data ${top.confidence.data}%, direction ${top.confidence.direction}%, strategy ${top.confidence.strategy}%, execution ${top.confidence.execution}%)` : ""),
    payoff.expectedMove ? `Breakeven${payoff.breakevens.length > 1 ? "s" : ""} ${payoff.breakevens.join(" / ")} vs expected range ${payoff.expectedMove.lowerBound}-${payoff.expectedMove.upperBound}` : "",
    `Max profit ${money(payoff.netMaxProfit ?? payoff.maxProfit)}, max loss ${money(payoff.netMaxLoss ?? payoff.maxLoss)} after costs` +
      (payoff.probabilityOfProfit !== null && payoff.probabilityOfProfit !== undefined ? `, ${payoff.probabilityOfProfit}% model probability of profit` : ""),
    top.riskCheck ? `Portfolio risk check: ${top.riskCheck.status}` : "Portfolio risk not checked (no user context)",
    top.similarCases ? `History: ${top.similarCases.summary}` : "",
  ].filter(Boolean);

  const whyNotOthers: RejectedStrategyDto[] = [
    ...opportunities.slice(1).map((opp) => ({
      strategy: opp.strategy,
      reason: `Scored ${opp.score} vs ${top.score}${biggestShortfall(top.scoreBreakdown, opp.scoreBreakdown) ? ` - ${biggestShortfall(top.scoreBreakdown, opp.scoreBreakdown)}` : ""}`,
    })),
    ...rejected,
  ];

  const keyRisks = [
    payoff.riskWarning ?? "",
    top.eventRisk ? `${top.eventRisk.riskLevel} event before expiry: ${top.eventRisk.name}` : "",
    worstStress ? `Worst stress case: ${worstStress.movePercent > 0 ? "+" : ""}${worstStress.movePercent}% move -> ${money(worstStress.pnl)}` : "",
    prediction && prediction.timingConfidence < 50 ? `Low timing confidence (${prediction.timingConfidence}%)` : "",
    top.similarCases && top.similarCases.reliability !== "INSUFFICIENT" && top.similarCases.winRate !== null && top.similarCases.winRate < 0.4
      ? `Similar past setups mostly lost (${Math.round(top.similarCases.winRate * 100)}% won)`
      : "",
    top.similarCases && top.similarCases.worstReturnOnRisk !== null && top.similarCases.worstReturnOnRisk <= -0.8
      ? `The worst similar case lost ${Math.round(-top.similarCases.worstReturnOnRisk * 100)}% of its maximum risk`
      : "",
  ].filter(Boolean);

  return {
    action: top.status === "READY" ? "TRADE" : "WATCH",
    headline:
      top.status === "READY"
        ? `${underlyingSymbol}: ${STRATEGY_LABELS[top.strategy]} - ready.`
        : `${underlyingSymbol}: ${STRATEGY_LABELS[top.strategy]} - watch, not yet actionable.`,
    strategy: top.strategy,
    whyThis,
    whyNotOthers,
    keyRisks,
    invalidation: top.invalidationConditions ?? [],
    validUntil: prediction?.validUntil ?? null,
    disclaimer: ADVICE_DISCLAIMER,
  };
}

/**
 * Radar-level best advice (Parts 50-51): the strongest actionable setups,
 * diversified. Every tracked name is treated as index-correlated, so at most
 * one pick per directional lean (three bullish stocks are one bet, not
 * three) and one per underlying.
 */
const INDEX_SYMBOLS = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX", "NIFTYNXT50"]);

/**
 * §52 - which independent thesis an opportunity expresses. Directional bets
 * on Indian stocks and indices share one market factor (every tracked name
 * is treated as index-correlated, as in portfolio risk); range and
 * volatility bets are grouped by sector (indices together).
 */
export function clusterKey(opp: Pick<RankedOpportunityDto, "underlyingSymbol" | "strategy">): string {
  const lean = strategyBias(opp.strategy);
  if (lean === "UP" || lean === "DOWN") return `${lean}|MARKET`;
  const symbol = opp.underlyingSymbol.toUpperCase();
  return `${lean}|${INDEX_SYMBOLS.has(symbol) ? "INDEX" : sectorOf(symbol) ?? symbol}`;
}

/** Tags each opportunity with its cluster; the best-scored member is the leader. */
export function assignClusters(ranked: RankedOpportunityDto[]): RankedOpportunityDto[] {
  const sizes = new Map<string, number>();
  for (const opp of ranked) sizes.set(clusterKey(opp), (sizes.get(clusterKey(opp)) ?? 0) + 1);
  const seen = new Set<string>();
  for (const opp of [...ranked].sort((a, b) => compareOpportunities({ expectedEdge: a.expectedEdge, score: a.confidenceScore }, { expectedEdge: b.expectedEdge, score: b.confidenceScore }))) {
    const key = clusterKey(opp);
    opp.cluster = { key, size: sizes.get(key) ?? 1, leader: !seen.has(key) };
    seen.add(key);
  }
  return ranked;
}

export function selectBestAdvice(ranked: RankedOpportunityDto[], limit = 3): RankedOpportunityDto[] {
  const picks: RankedOpportunityDto[] = [];
  const usedClusters = new Set<string>();
  const usedSymbols = new Set<string>();
  const actionable = ranked.filter((opp) => opp.status === "READY" || opp.status === "WATCH").sort((a, b) => {
    const rank = (status: string) => (status === "READY" ? 0 : 1);
    return rank(a.status) - rank(b.status) || compareOpportunities({ expectedEdge: a.expectedEdge, score: a.confidenceScore }, { expectedEdge: b.expectedEdge, score: b.confidenceScore });
  });

  for (const opp of actionable) {
    // One pick per independent thesis: a cluster (same direction on the same factor) counts once.
    const cluster = opp.cluster?.key ?? clusterKey(opp);
    if (usedSymbols.has(opp.underlyingSymbol) || usedClusters.has(cluster)) continue;
    picks.push(opp);
    usedSymbols.add(opp.underlyingSymbol);
    usedClusters.add(cluster);
    if (picks.length >= limit) break;
  }
  return picks;
}
