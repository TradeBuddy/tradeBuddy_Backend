import { z } from "zod";
import { traderTypes } from "./auth.model.js";
import type { ReasonCode, RecommendationState } from "../services/reasonCodes.js";
import type { ConfidenceLevelsDto, ExitPlanDto } from "../services/strategyGates.js";
import type { ExpectedEdgeDto } from "../services/opportunityRanking.js";
import type {
  ConfidenceBreakdownDto,
  EventRiskDto,
  NetGreeksDto,
  RiskCheckDto,
  ScoreBreakdownDto,
  StrategyLegDto,
  StrategyType,
} from "./strategy.model.js";
import type { DataQualityDto, IndiaVixDetailsDto, MarketCondition, MarketSentiment } from "./marketRegime.model.js";
import type { PredictionDto } from "./prediction.model.js";
import type { SafeModePolicy } from "../services/safeMode.service.js";
import type { RadarDecision } from "../services/signalAssessment.service.js";

/** STALE = served from a frozen snapshot (market closed) - informational only, never actionable. */
export type OpportunityLifecycleStatus =
  | "EMERGING"
  | "WATCH"
  | "READY"
  | "WEAKENING"
  | "DECAYING"
  | "PAUSED"
  | "INVALIDATED"
  | "EXPIRED"
  | "STALE";

export interface RankedOpportunityDto {
  rank: number;
  underlyingSymbol: string;
  strategy: StrategyType;
  strategyLabel: string;
  status: OpportunityLifecycleStatus;
  /** Increments each time the strikes/expiry are re-selected for this symbol+strategy. */
  predictionVersion?: number;
  /** When this version (these strikes) first appeared on the radar - how long the signal has been live. */
  signalSince?: string;
  /** When it entered its current status (e.g. how long it has been READY). After a restart: the version's start. */
  statusSince?: string;
  confidenceScore: number;
  confidence?: ConfidenceBreakdownDto;
  riskCheck?: RiskCheckDto;
  invalidationConditions?: string[];
  dataQuality?: DataQualityDto | null;
  /** Feed timestamp of the underlying price this was computed from. */
  dataTimestamp?: string | null;
  /** The underlying's independent-evidence prediction at this scan. */
  prediction?: Pick<PredictionDto, "direction" | "probabilityUp" | "directionConfidence" | "expectedRange" | "summary" | "validUntil"> | null;
  /** Share of the version's expected move already travelled in its direction (>= DECAY_THRESHOLD = DECAYING; SQ_DECAY_THRESHOLD). */
  decay?: { travelledFraction: number; spotAtVersion: number; expectedMoveAtVersion: number | null } | null;
  /** Why it's held at WATCH/PAUSED (conflicts, unconfirmed direction change, event). */
  heldBack?: string[];
  /** AI second check (aiSignalReview.service.ts); absent when off or not answered yet. */
  aiReview?: import("../services/aiSignalReview.service.js").AiReviewDto;
  /** OPTIONS_PLAYBOOK=ON: this setup fits a trade type's tested rule (strategyPlaybook.ts). */
  bestFit?: import("../services/strategyPlaybook.js").BestFitDto | null;
  /** C1 (signalQuality): BUY = may be offered as a trade; RESEARCH = multi-leg, research / advanced view only (no buy action). */
  surface?: "BUY" | "RESEARCH";
  /** The underlying's Radar decision (STRONG_SETUP ... NO_TRADE). */
  decision?: RadarDecision;
  /** Rulebook §65 state (QUALIFIED / WATCH / WAIT_CONFIRMATION / WEAKENING ...). */
  recommendationState?: RecommendationState;
  /** §57 - High/Medium/Low per dimension; confidenceScore is a ranking fit, not a probability. */
  confidenceLevels?: ConfidenceLevelsDto;
  /** High / Medium / Low with its five factors (see opportunityGrade.ts). */
  grade?: import("../services/opportunityGrade.js").OpportunityGradeDto;
  expiry?: string;
  /** The underlying's nearest expiry this scan - whether `expiry` is it (a Scalper trades only the nearest). */
  nearestExpiry?: string;
  exitPlan?: ExitPlanDto;
  validUntil?: string;
  /** §56 ranking key - expected edge per unit of risk. Needed as `score` for the shared comparator. */
  expectedEdge?: ExpectedEdgeDto | null;
  /**
   * §52 - opportunities expressing the same thesis (direction x market
   * factor) share a cluster; only the leader counts as an independent idea.
   */
  cluster?: { key: string; size: number; leader: boolean };
  /**
   * Personalized only: the entry trigger on the viewer's entry timeframe (trader type profile) and how this
   * setup's direction fits it.
   */
  timeframeSignal?: import("../services/timeframeSignal.service.js").TimeframeSignalDto;
  /**
   * Personalized only: the viewer's primary / confirmation / entry timeframes and the BUY / WATCH / AVOID decision
   * for this setup's direction. Anything but BUY holds a READY setup at WATCH (timeframeSignal.service.ts).
   */
  multiTimeframe?: import("../services/timeframeSignal.service.js").SetupTimeframeDto;
  /**
   * Personalized only: expected move and probability of profit over the viewer's holding period (intraday / swing /
   * to expiry), after charges and the exit spread. `probabilityOfProfit` above stays the to-expiry figure.
   */
  holdingOutlook?: import("../services/holdingOutlook.js").HoldingOutlookDto | null;
  /** Short-term trade against (or without) the daily trend - offered to short-hold trader types only. */
  shortTermOnly?: boolean;
  /** The setup this stock's row shows - held steady so the row doesn't swap strategies (or directions) on every tick. */
  symbolLead?: boolean;
  riskClass: "CONSERVATIVE" | "MODERATE" | "AGGRESSIVE";
  spotPrice: number;
  netPremium: number;
  /** Per-lot maximum loss after estimated costs when available, matching locked trades. Null = unlimited. */
  maxLoss: number | null;
  /** Approximate capital a broker blocks for one lot - lets the shared list be checked against each viewer's margin. */
  marginRequired?: number | null;
  /** Per-lot potential maximum profit after estimated costs when available; not live or realized P&L. */
  maxProfit: number | null;
  riskRewardRatio: number | null;
  breakevens: number[];
  legs: StrategyLegDto[];
  /** null = the position's Greeks couldn't be determined (never a fabricated zero). */
  netGreeks: NetGreeksDto | null;
  probabilityOfProfit: number | null;
  reason: string;
  /** PRD §8 footnote: present only for unlimited-risk structures (SHORT_STRADDLE/SHORT_STRANGLE). */
  riskWarning?: string;
  marketEvidence: {
    regimeCondition: MarketCondition;
    regimeSentiment: MarketSentiment;
    indiaVix: number | null;
    putCallRatio: number | null;
    averageIv: number | null;
    eventRisk: EventRiskDto | null;
  };
  scoreBreakdown: ScoreBreakdownDto;
  lastRecalculated: string;
}

export interface RadarSummaryDto {
  /** NSE session check (Mon-Fri 09:15-15:30 IST, holidays not accounted for) - lets the dashboard distinguish "market is shut" from "something's broken" when there are zero opportunities. */
  isMarketOpen: boolean;
  /** LIVE = computed from fresh data this scan; STALE = feed/data not live; MARKET_CLOSED = frozen last-session snapshot (lastRecalculated is when it was really computed). */
  dataStatus?: "LIVE" | "STALE" | "MARKET_CLOSED";
  /** Shared setups this viewer's account can't take (margin, exposure, loss limit, capital) - with the reason. Only on per-user summaries. */
  blockedForYou?: Array<{ underlyingSymbol: string; strategy: StrategyType; strategyLabel: string; reason: string }>;
  /** Radar spec §1 - advance/decline across tracked equities (null ratio = too few fresh prices). */
  marketBreadth?: import("../services/market.service.js").MarketBreadthDto;
  marketMode: {
    sentiment: MarketSentiment;
    condition: MarketCondition;
    description: string;
  };
  indiaVix: IndiaVixDetailsDto | null;
  majorEventRisk: {
    active: boolean;
    name: string | null;
    riskLevel: string | null;
    warning: string | null;
  };
  optionsEnvironment: "HIGH_VOLATILITY" | "MODERATE_VOLATILITY" | "LOW_VOLATILITY" | "VOLATILITY_EXPANSION" | "VOLATILITY_COMPRESSION";
  trackedUnderlyingsCount: number;
  totalOpportunitiesFound: number;
  topOpportunities: RankedOpportunityDto[];
  /** Predictions that stopped qualifying (or expired) in this scan, with why - covers personalized views too. */
  recentlyInvalidated?: Array<{
    underlyingSymbol: string;
    strategy: StrategyType;
    previousState: OpportunityLifecycleStatus;
    newState: OpportunityLifecycleStatus;
    reason: string;
    at: string;
  }>;
  /** Up to three diversified actionable setups - at most one per directional lean and per underlying (index-correlated names are one bet). */
  bestAdvice?: RankedOpportunityDto[];
  safeMode?: SafeModePolicy;
  /** The decision for EVERY scanned underlying - including NO_TRADE / POOR_LIQUIDITY / INSUFFICIENT_DATA ones with no card. */
  symbolDecisions?: Array<{
    underlyingSymbol: string;
    decision: RadarDecision;
    reason: string;
    evaluatedAt: string;
    /** Regime state (§4) and the rulebook state of the answer (§65). */
    marketState?: string | null;
    finalState?: RecommendationState;
    /** Standard codes and the full reason when nothing is offered (§§34, 66). */
    noTradeCodes?: ReasonCode[];
    noTradeReason?: string;
  }>;
  /** What caused this summary: SCHEDULED_SCAN, or an event trigger (VWAP_BREAK, BOX_BREAKOUT, OI_SPIKE...). */
  lastTrigger?: { trigger: string; symbols: string[]; at: string };
  lastRecalculated: string;
}

export interface RadarAlertDto {
  id: string;
  type: "STATE_CHANGE" | "SCORE_CHANGE" | "VIX_ALERT" | "EVENT_ALERT" | "UNUSUAL_ACTIVITY" | "SAFE_MODE";
  /** "MARKET" for market-wide VIX_ALERT/EVENT_ALERT, which aren't tied to one underlying. */
  underlyingSymbol: string;
  /** Absent for VIX_ALERT/EVENT_ALERT/UNUSUAL_ACTIVITY - those aren't about one specific strategy. */
  strategy?: StrategyType;
  previousState?: OpportunityLifecycleStatus;
  newState?: OpportunityLifecycleStatus;
  /** Absent for VIX_ALERT/EVENT_ALERT. */
  confidenceScore?: number;
  scoreShift?: number;
  message: string;
  timestamp: string;
}

/** GET /radar/timeframes/:symbol - preview another trader type's read; default is the caller's own. */
export const timeframeQuerySchema = z.object({ traderType: z.enum(traderTypes).optional() });
