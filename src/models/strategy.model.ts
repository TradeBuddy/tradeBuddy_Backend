import { z } from "zod";
import type { MarketRegimeDto } from "./marketRegime.model.js";
import type { EventRiskLevel } from "./marketEvent.model.js";
import type { AdviceDto, PredictionDto } from "./prediction.model.js";
import type { SafeModeLevel } from "../services/safeMode.service.js";
import type { RadarDecision, RejectionCategory, SignalAssessmentDto } from "../services/signalAssessment.service.js";
import type { ReasonCode, RecommendationState } from "../services/reasonCodes.js";
import type { ConfidenceLevelsDto, ExitPlanDto } from "../services/strategyGates.js";
import type { StressTestDto } from "../services/payoff.service.js";
import type { MarketStateDto } from "../services/marketState.service.js";
import type { PositionSizingDto, RadarStatus, SetupRole } from "../services/radarOutput.js";
import type { MarketBreadthDto } from "../services/market.service.js";
import type { EquitySetupDto } from "../services/equitySetup.js";
import type { ExpectedEdgeDto } from "../services/opportunityRanking.js";

export type StrategyType =
  | "LONG_CALL"
  | "LONG_PUT"
  | "BULL_CALL_SPREAD"
  | "BEAR_PUT_SPREAD"
  | "BULL_PUT_SPREAD"
  | "BEAR_CALL_SPREAD"
  | "LONG_STRADDLE"
  | "LONG_STRANGLE"
  | "SHORT_STRADDLE"
  | "SHORT_STRANGLE"
  | "IRON_CONDOR"
  | "IRON_BUTTERFLY"
  | "BUTTERFLY"
  | "CALENDAR_SPREAD"
  | "PUT_BUTTERFLY"
  | "DIAGONAL_SPREAD"
  | "CALL_RATIO_SPREAD"
  | "PUT_RATIO_SPREAD"
  | "CALL_BACKSPREAD"
  | "PUT_BACKSPREAD"
  | "COVERED_CALL"
  | "PROTECTIVE_PUT"
  | "COLLAR";

export const strategyTypeValues = [
  "LONG_CALL",
  "LONG_PUT",
  "BULL_CALL_SPREAD",
  "BEAR_PUT_SPREAD",
  "BULL_PUT_SPREAD",
  "BEAR_CALL_SPREAD",
  "LONG_STRADDLE",
  "LONG_STRANGLE",
  "SHORT_STRADDLE",
  "SHORT_STRANGLE",
  "IRON_CONDOR",
  "IRON_BUTTERFLY",
  "BUTTERFLY",
  "CALENDAR_SPREAD",
  "PUT_BUTTERFLY",
  "DIAGONAL_SPREAD",
  "CALL_RATIO_SPREAD",
  "PUT_RATIO_SPREAD",
  "CALL_BACKSPREAD",
  "PUT_BACKSPREAD",
  "COVERED_CALL",
  "PROTECTIVE_PUT",
  "COLLAR",
] as const satisfies readonly StrategyType[];

export const explainOpportunitySchema = z.object({
  strategy: z.enum(strategyTypeValues),
  /** Optional free-text question, e.g. "what happens if NIFTY falls 2%?" - answered using only the opportunity's own data, never invented. */
  question: z.string().min(1).max(500).optional(),
});

export type ExplainOpportunityInput = z.infer<typeof explainOpportunitySchema>;

const chatMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().min(1).max(2000),
});

export const chatOpportunitySchema = z.object({
  symbol: z.string().min(1).max(30),
  /** Optional - narrows the grounding data to one strategy instead of the full ranked list. */
  strategy: z.enum(strategyTypeValues).optional(),
  message: z.string().min(1).max(500),
  /** Prior turns of this conversation, oldest first - the server is stateless and re-fetches live opportunity data on every call. */
  history: z.array(chatMessageSchema).max(20).optional(),
});

export type ChatOpportunityInput = z.infer<typeof chatOpportunitySchema>;

export interface StrategyLegDto {
  action: "BUY" | "SELL";
  /** EQ = shares of the underlying (covered call / protective put / collar); strike is unused for it. */
  optionType: "CE" | "PE" | "EQ";
  /** Shares the user already holds - part of the payoff, but not a new order (no transaction cost). */
  existingPosition?: boolean;
  strike: number;
  expiry: string;
  instrumentKey: string;
  symbol: string;
  ltp: number;
  bid: number | null;
  ask: number | null;
  /** Quantity resting at the best bid / ask - the depth this leg would trade against (null = not reported). */
  bidQty?: number | null;
  askQty?: number | null;
  volume: number | null;
  oi: number | null;
  lotSize: number;
  /** Executable price used for every payoff figure: ask (+ slippage) for a BUY, bid (- slippage) for a SELL. Absent on legacy snapshots, which fall back to ltp. */
  entryPrice?: number;
  /** Feed timestamp of this leg's quote. */
  quoteTimestamp?: string;
  iv?: number | null;
  delta?: number | null;
  gamma?: number | null;
  theta?: number | null;
  vega?: number | null;
  rho?: number | null;
}

export interface NetGreeksDto {
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  rho?: number;
  /** FEED = every leg's Greeks came from the broker; MODEL = Black-Scholes from IV; MIXED = both. */
  source?: "FEED" | "MODEL" | "MIXED";
}

export interface StressScenarioDto {
  movePercent: number;
  /** P&L at expiry (rupees) if the underlying moves by movePercent. */
  pnl: number;
}

export interface PayoffCurvePointDto {
  underlyingPrice: number;
  pnl: number;
}

export interface ExpectedMoveDto {
  /** 1-standard-deviation expected move by expiry, in underlying points: spot * averageIv * sqrt(daysToExpiry / 365). */
  points: number;
  /** Same figure as a % of spot. */
  percent: number;
  /** Implied 1-SD price range by expiry. */
  lowerBound: number;
  upperBound: number;
}

export interface SupportResistanceDto {
  nearestSupport: number | null;
  nearestResistance: number | null;
  /** min(distance to support, distance to resistance) as a % of spot; null when neither level was found. */
  distancePercent: number | null;
}

export interface PayoffDto {
  /** V2.3 OPT-03: EXACT_EXPIRY (same-expiry, piecewise-linear) or SCENARIO_ESTIMATE (calendar / diagonal model estimate). */
  payoffBasis?: "EXACT_EXPIRY" | "SCENARIO_ESTIMATE";
  /** Negative = net debit paid, positive = net credit received. In rupees, already scaled by lot size. */
  netPremium: number;
  /** A positive rupee figure, or null = theoretically unlimited (PRD §8 footnote: naked short straddle/strangle - a large adverse move has no loss cap). */
  maxLoss: number | null;
  /** null = theoretically unlimited (a naked long call/straddle/strangle's upside). */
  maxProfit: number | null;
  /** maxProfit after round-trip transaction costs; null when unlimited. <= 0 means costs eat the whole edge. */
  netMaxProfit?: number | null;
  /** maxLoss plus round-trip transaction costs; null when unlimited. */
  netMaxLoss?: number | null;
  /** 1 or 2 underlying prices depending on the strategy. */
  breakevens: number[];
  /** §§42-43 - underlying ranges at expiry where the position is profitable / loses, after costs. null bound = open-ended. */
  profitZones?: Array<{ from: number | null; to: number | null }>;
  lossZones?: Array<{ from: number | null; to: number | null }>;
  /** netMaxProfit / netMaxLoss (after costs); null when either side is unlimited (ratio against infinity is meaningless). */
  riskRewardRatio: number | null;
  /** P&L at expiry for +-1/2/5/10% underlying moves. */
  stressScenarios?: StressScenarioDto[];
  /** Net Greeks for the combined multi-leg position */
  netGreeks?: NetGreeksDto;
  /** Probability of Profit estimate (0-100 percentage) */
  probabilityOfProfit?: number | null;
  /** Approximate capital a broker would block for this position - see payoff.service.ts's estimateMarginRequired. */
  marginRequired?: number;
  /** Approximate STT/exchange/SEBI/stamp-duty/GST/brokerage for opening every leg - see payoff.service.ts's estimateTransactionCost. */
  estimatedTransactionCost?: number;
  /** Array of underlying price -> PnL points for rendering payoff diagrams */
  curvePoints?: PayoffCurvePointDto[];
  /** PRD §8 footnote: set only when maxLoss is null - an explicit compliance warning for unlimited-risk structures. */
  riskWarning?: string;
  /** PRD §10: how far the underlying is expected to move by expiry, from ATM IV. Null when IV or days-to-expiry weren't available. */
  expectedMove?: ExpectedMoveDto | null;
}

export interface ScoreBreakdownDto {
  regimeClarity: number;
  liquidity: number;
  ivPositioning: number;
  vixAdjustment: number;
  expirySweetSpot: number;
  riskRewardScore: number;
  /** 0 or negative. */
  eventRiskPenalty: number;
  /** Signed - the personalization bonus/penalty from the user's riskLevel match. */
  riskLevelAdjustment: number;
  /** 0-10: how well this strategy's lean matches the independent-evidence prediction (0 when there's no prediction). */
  predictionAlignment?: number;
  /** 0 or negative - how much the raw score was scaled down for incomplete/degraded input data (score x dataQuality). */
  dataQualityAdjustment?: number;
  /** How strongly the option chain's OI structure (PCR) confirms the regime's sentiment. 0 when neutral or unavailable. */
  oiStructure: number;
  /** Alignment of the realized multi-week price trend with the regime's sentiment (or its absence, for neutral setups). */
  trendStrength: number;
  /** Distance from the nearest daily-chart swing high/low, as a proxy for reversal risk right at entry. */
  supportResistance: number;
  /** Agreement between short-term (intraday) and medium-term price direction and the regime's sentiment. */
  multiTimeframeAlignment: number;
  /** Signed - a bounded nudge from this strategy+regime combination's own historical win rate. 0 until enough closed trades exist. */
  historicalPerformance: number;
  /** Net delta pointing the right way for the regime's sentiment (or near-zero for a neutral strategy), plus theta efficiency. */
  greeksAlignment: number;
}

export interface EventRiskDto {
  name: string;
  riskLevel: EventRiskLevel;
}

export interface ScoredOpportunityDto {
  strategy: StrategyType;
  legs: StrategyLegDto[];
  reason: string;
  payoff: PayoffDto;
  /** Per user (opportunity detail): expected move and probability of profit over their holding period - holdingOutlook.ts. */
  holdingOutlook?: import("../services/holdingOutlook.js").HoldingOutlookDto | null;
  /** 0-100, after the event-risk penalty and personalization adjustment. */
  score: number;
  scoreBreakdown: ScoreBreakdownDto;
  /** V2.3 OPT-01: authoritative normalized score (fixed denominator, penalties after) - reported, not yet the gate. */
  normalizedScore?: number;
  /** V2.3 central validation engine: this strategy's trading status (validationGate.ts); absent when VALIDATION_GATE=OFF. */
  validation?: import("../services/validationGate.js").RecommendationValidation;
  /** V2.3 OPT-01: the production (pre-normalisation) score, kept whichever score gates. */
  legacyScore?: number;
  /** Which score drives READY / WATCH (OPTIONS_SCORE_MODE). */
  scoreMode?: "LEGACY" | "NORMALIZED_RESEARCH";
  /** Status the normalised score would give at the research cut-offs (comparison; the gate only in NORMALIZED_RESEARCH). */
  normalizedStatus?: "READY" | "WATCH" | "EMERGING";
  /** V2.3 OPT-07: technical setup score only (no penalties, no history, no data-quality scaling), 0-100. */
  technicalScore?: number;
  eventRisk: EventRiskDto | null;
  /** Deterministic lifecycle state derived from the current adjusted score. */
  status: "EMERGING" | "WATCH" | "READY";
  /**
   * A short-term trade against (or without) the daily trend, offered because the five-minute read is confident the
   * other way - for same-day / short-hold trader types only (strategy.service shortTermCandidates).
   */
  shortTermOnly?: boolean;
  netGreeks?: NetGreeksDto;
  probabilityOfProfit?: number | null;
  /** PRD §10: this underlying's nearest daily-chart swing levels and distance from spot - market context, not strategy-specific, so it's the same for every candidate on this underlying. Null when no candle history was available yet. */
  supportResistance: SupportResistanceDto | null;
  /** Separate confidence dimensions (0-100) so one number never hides which part is weak. */
  confidence?: ConfidenceBreakdownDto;
  /** Portfolio/margin check for the requesting user. Absent on the anonymous scan. */
  riskCheck?: RiskCheckDto;
  /** Conditions under which this opportunity must be re-evaluated or dropped - checked on every scan. */
  invalidationConditions?: string[];
  /** Spot levels that invalidate this exact prediction version - enforced by the radar on every scan. */
  invalidationLevels?: { below: number | null; above: number | null };
  /** Outcomes of the most similar settled setups of this strategy (retrieved, not predicted). */
  similarCases?: SimilarCasesDto;
  /** Strategy-specific quality: strike fit vs expected range, risk check, history (0-100, null = not measurable). */
  quality?: { strike: number | null; risk: number | null; historical: number | null };
  /** Held at WATCH because of signal conflicts, an unconfirmed direction change, or an event in progress. */
  heldBack?: string[];
  /** AI second check (aiSignalReview.service.ts); absent when off or not answered yet. */
  aiReview?: import("../services/aiSignalReview.service.js").AiReviewDto;
  /** OPTIONS_PLAYBOOK=ON: this setup fits a trade type's tested rule (strategyPlaybook.ts). */
  bestFit?: import("../services/strategyPlaybook.js").BestFitDto | null;
  /** The expiry this structure uses - chosen among the nearest and next expiries (§37). */
  expiry?: string;
  /** Rulebook §65 state for this opportunity. */
  recommendationState?: RecommendationState;
  /** A structure that beats this one but hasn't yet held its lead long enough to replace it (strike hysteresis). */
  pendingChallenger?: string | null;
  /** §57 - qualitative agreement per dimension (never a probability). */
  confidenceLevels?: ConfidenceLevelsDto;
  /** §§44-47 - target (not max profit), risk limit, time stop, profit protection. */
  exitPlan?: ExitPlanDto;
  /** §54 - spot/IV shocks, spread widening, liquidity, gaps, expiry outcomes. */
  stressTest?: StressTestDto;
  /** §49 - recalculate after this. */
  validUntil?: string;
  /** §56 - expected P&L after costs under the fat-tailed forecast, and per unit of risk (the ranking key). */
  expectedEdge?: ExpectedEdgeDto | null;
  /** Radar spec §21 status for this setup. */
  radarStatus?: RadarStatus;
  /** Radar spec §16 - what must happen before entering. */
  entryTrigger?: string;
  /** Radar spec §9 - lots from the per-trade risk limit, never a fixed count. */
  positionSizing?: PositionSizingDto;
  /** Radar spec §15 - the one primary setup for this underlying, or an alternative. */
  setupRole?: SetupRole;
  /** High / Medium / Low from direction, risk/reward, confidence, liquidity and expected profit - with each factor's reason. */
  grade?: import("../services/opportunityGrade.js").OpportunityGradeDto;
}

/** How the most similar settled setups of this strategy actually turned out. */
export interface SimilarCasesDto {
  sampleSize: number;
  decisiveSample: number;
  winRate: number | null;
  /** Win rate with closer cases weighted more. */
  weightedWinRate: number | null;
  /** Mean realized P&L / max loss. */
  avgReturnOnRisk: number | null;
  worstReturnOnRisk: number | null;
  /** INSUFFICIENT < 10 cases, LOW < 30 - never presented as strong evidence. */
  reliability: "INSUFFICIENT" | "LOW" | "OK";
  examples: Array<{ underlyingSymbol: string; date: string; regimeCondition: string; outcome: string; returnOnRisk: number | null; distance: number }>;
  summary: string;
}

export interface ConfidenceBreakdownDto {
  data: number;
  direction: number;
  strategy: number;
  execution: number;
}

export interface RiskCheckDto {
  status: "PASSED" | "BLOCKED" | "UNAVAILABLE";
  reasons: string[];
  availableMargin: number | null;
  /** The user's current net delta notional (INR) in this underlying, before this trade. */
  underlyingDeltaNotional: number | null;
  portfolioDeltaNotional: number | null;
}

/** PRD §92: why a strategy that the regime *could* suggest was not offered. */
export interface RejectedStrategyDto {
  strategy: StrategyType;
  reason: string;
  category?: RejectionCategory;
  /** Standard reason code (§33). */
  code?: ReasonCode;
}

export interface OpportunityResponseDto {
  underlyingSymbol: string;
  regime: MarketRegimeDto;
  /** Ranked best-first. Empty = "no suitable opportunity" - see noOpportunityReason for why (market conditions, illiquidity, or the user's own preferences filtered everything out). */
  opportunities: ScoredOpportunityDto[];
  noOpportunityReason: string | null;
  /** Candidates considered and why each was dropped (hard gates, risk, liquidity). */
  rejectedStrategies?: RejectedStrategyDto[];
  /** When this evaluation ran - every field above reflects data as of this moment. */
  evaluatedAt?: string;
  /** Independent-evidence direction/magnitude/timing read. Null when data isn't live. */
  prediction?: PredictionDto | null;
  /** The single best recommendation (TRADE / WATCH / NO_TRADE) with why and why-not. */
  advice?: AdviceDto;
  /** Safe-mode level applied to this evaluation. */
  safeMode?: SafeModeLevel;
  /** Confirmations, conflicts, timeframes, sector, OI, per-dimension quality (Parts 17-18, 28, 46). */
  signals?: SignalAssessmentDto | null;
  /** The Radar decision for this underlying (Part 47). */
  decision?: { decision: RadarDecision; reason: string };
  /** Regime / direction / volatility / structure read that chose the candidates (§§4-24). */
  marketState?: MarketStateDto | null;
  /** §65 state of the whole answer. */
  finalState?: RecommendationState;
  /** Standard codes behind a NO_TRADE answer (§66). */
  noTradeCodes?: ReasonCode[];
  /** Radar spec §21 status of the whole answer. */
  radarStatus?: RadarStatus;
  /** Radar spec §1 - advance/decline across tracked equities at evaluation time. */
  breadth?: MarketBreadthDto;
  /** Radar spec §4 - cash-equity setup, evaluated for stocks when no option structure passes. */
  equitySetup?: EquitySetupDto | null;
}
