import type { FuturesSignal, OIClassification } from "./futures.types.js";
import type { DirectionalRegime, VolatilityRegime } from "../calculations/regime.js";
import type { DirectionScore } from "../strategies/scoring.js";
import type { Condition, Profile, Side } from "../strategies/types.js";
import type { BiasRead, HierarchyLevel, ReliabilityBreakdown, ValidationCheck } from "../calculations/strategyValidation.js";

export type OpportunityStatus = "EMERGING" | "WATCH" | "READY" | "REJECTED";

/** Spec §9 classification - direction and status are separate fields. */
export type Direction = "BUY" | "SELL" | "NEUTRAL";
export type ClassificationStatus = "READY" | "WATCH" | "EMERGING" | "AVOID" | "NO_TRADE" | "DATA_UNAVAILABLE";

/** Machine-readable reason codes (with a readable message alongside). */
export type ReasonCode =
  | "STALE_QUOTE" | "INSUFFICIENT_HISTORY" | "NO_ATR" | "NO_BASIS" | "LOW_DATA_COVERAGE"
  | "NO_STRATEGY_CONDITIONS" | "SCORE_BELOW_WATCH" | "SCORE_BELOW_READY" | "DIRECTION_GAP" | "CONFLICTING_SIGNALS"
  | "LOW_LIQUIDITY" | "POOR_RISK_REWARD" | "EVENT_RISK" | "EXPIRY_RISK" | "NEGATIVE_HISTORICAL_EXPECTANCY"
  | "INSUFFICIENT_VALIDATION" | "STRATEGY_NOT_VALIDATED" | "TODAY_IN_PROFIT" | "TODAY_NOT_IN_PROFIT" | "VALIDATED" | "ALL_CHECKS_PASSED" | "RESEARCH_REPLAY_ONLY" | "MARGIN_NOT_CHECKED" | "EXPIRY_UNKNOWN"
  | "MARKET_SESSION_CLOSED" | "INTRADAY_CUTOFF" | "ENTRY_CUTOFF" | "AWAITING_CONFIRMATION" | "RISK_KILL_SWITCH" | "INVALID_CONTRACT" | "NEUTRAL_BIAS"
  | "AGAINST_MARKET_TREND" | "PROFILE_PAUSED" | "EVENT_IN_HOLDING_WINDOW" | "VIX_RISING" | "STRATEGY_NOT_PERMITTED"
  | "FUTURES_RECOMMENDATIONS_OFF" | "FUTURES_SELL_OFF" | "INSUFFICIENT_CAPITAL" | "EXPIRY_UNSUITABLE"
  | "AI_SAYS_WAIT" | "AI_SAYS_AVOID" | "WORLD_NEWS";

export interface Classification {
  direction: Direction;
  status: ClassificationStatus;
  reasonCodes: ReasonCode[];
  reasons: Array<{ code: ReasonCode; message: string }>;
  /** The strategy behind the candidate side (also for WATCH / AVOID), if any. */
  candidateStrategyId: string | null;
  /** Policy-applied score of the candidate side (0-100). */
  setupScore: number;
  scoringPolicy: string;
  /** Spec §4: BUY − SELL with configurable neutral / strong bands. Description only - never a signal. */
  bias?: BiasRead;
  /** What the strategy layer concluded, for the table's Engine column (never blank). */
  engineLabel?: string;
  /**
   * RESEARCH: every live check passed, but the strategy isn't validated yet (not enough history - NOT a failed one).
   * Shown as "Research · paper only": it may be paper traded to build forward evidence, never issued as a signal.
   */
  research?: boolean;
}

export interface MarketView {
  /** From this module's BUY vs SELL scores: >= 10 points apart = a lean. Not a signal on its own. */
  lean: "BULLISH" | "BEARISH" | "NEUTRAL";
  /** BUY score - SELL score. */
  leanStrength: number;
  /** Typical (1 standard deviation) move over the profile's holding period from 20-day realised volatility. */
  expectedRange: { lower: number; upper: number; horizonDays: number; annualVolatilityPct: number; basis: string } | null;
  /** The prediction engine's latest read for this underlying (the same engine the options Radar uses), if fresh. */
  enginePrediction: { direction: string; probabilityUp: number; directionConfidence: number; summary: string; at: string; source: string } | null;
}

export interface RiskCheck {
  check: string;
  /** null = could not be checked (e.g. broker margin not integrated). */
  passed: boolean | null;
  detail: string;
}

export interface StrategyResult {
  id: string;
  version: number;
  name: string;
  side: Side;
  eligible: boolean;
  conditions: Condition[];
}

/** The chosen strategy + side's record in the latest full-universe backtest of this profile (the evidence gate). */
/** What past trades of one strategy + side + style looked like, per trade in R (1R = the planned net loss at the stop). */
export interface TradeOutcomeModel {
  wins: number;
  losses: number;
  avgWinR: number;
  avgLossR: number;
  /** Median favourable / adverse excursion while open, in R. */
  mfeMedianR: number | null;
  maeMedianR: number | null;
  /** % of trades that reached Target 1 / Target 2. */
  t1HitRate: number | null;
  t2HitRate: number | null;
}

export interface BacktestEvidence {
  passed: boolean;
  detail: string;
  trades: number;
  totalNet: number | null;
  profitFactor: number | null;
  winRate: number | null;
  runId: string | null;
  testedAt: string | null;
  period: { from: string; to: string } | null;
  /** Walk-forward periods of the backtest that made money, out of how many (null = not recorded). */
  profitablePeriods?: number | null;
  periods?: number | null;
  /** Validation verdict of this strategy + direction + profile (replay-based evidence). */
  verdict?: string | null;
  /** Past testing: % of trades that reached Target 1 / were stopped before Target 1, and the average net R per trade. */
  t1HitRate?: number | null;
  stopBeforeT1Rate?: number | null;
  expectancyR?: number | null;
  /** Trade-outcome model from the same validation (win / loss counts and sizes in R, typical excursions, target hit rates) - feeds the expected-return estimate. */
  outcome?: TradeOutcomeModel | null;
  /** 0-100 historical reliability (expectancy, profit factor, trades, drawdown, out-of-sample, walk-forward). */
  reliabilityScore?: number | null;
  /** Spec §8: the exact cohort that decided this verdict (strategy + version + profile + direction, over N instruments). */
  cohort?: { label: string; strategyId: string; strategyVersion: number | null; profile: string; side: string; instruments: number | null; period: { from: string; to: string } | null; source: string; runId: string | null } | null;
  /** Spec §8: decision cohort plus narrower cohorts (information only). */
  hierarchy?: HierarchyLevel[];
  /** Spec §11: the reliability breakdown behind `reliabilityScore`. */
  reliability?: ReliabilityBreakdown | null;
  /** Spec §9 state (VALIDATED / PRELIMINARY / FAILED ...). */
  validationStatus?: string | null;
  checks?: ValidationCheck[];
  /** Spec §17 lifecycle state (calculations/lifecycle.ts) - only ACTIVE can make a setup READY. */
  lifecycle?: string | null;
  /** The lifecycle allows forward paper trading (HISTORICAL_PASSED, PAPER_TESTING, VALIDATED) - never READY by itself. */
  paperEligible?: boolean;
  metrics?: Record<string, unknown> | null;
}

/** One line of the "what's needed for READY" checklist. passed null = couldn't be checked. */
export interface ReadinessItem {
  key: string;
  label: string;
  group: "DATA" | "STRATEGY" | "SCORE" | "RISK" | "SESSION" | "VALIDATION" | "STABILITY" | "CONTRACT" | "CAPITAL";
  passed: boolean | null;
  detail: string;
  /** Spec §13 state; a mandatory FAILED check blocks READY whatever the score. */
  state?: "PASSED" | "FAILED" | "PENDING" | "NOT_APPLICABLE" | "UNAVAILABLE";
  mandatory?: boolean;
}
export interface Readiness {
  items: ReadinessItem[];
  passed: number;
  /** Applicable checks only (NOT_APPLICABLE excluded). */
  total: number;
  blockers?: string[];
  pending?: string[];
  mandatoryPassed?: number;
  mandatoryTotal?: number;
  optionalPassed?: number;
  optionalTotal?: number;
  /** The first thing standing between this setup and READY (or why to avoid it). Null when READY. */
  nextStep: string | null;
  /** The strategy whose conditions are listed (the candidate, or the closest one when nothing qualifies). */
  strategyId: string | null;
}
export interface TimeframeRead { role: "entry" | "confirmation" | "primary"; timeframe: string; direction: 1 | -1 | 0; strength: number | null; adx: number | null }
export interface RiskLevel { level: "LOW" | "MODERATE" | "HIGH"; reasons: string[] }
export interface FuturesIntel {
  stopDistancePct: number | null;
  atrPct: number | null;
  spreadPct: number | null;
  basis: number | null;
  fairValueDeviationPct: number | null;
  futuresChangePct: number | null;
  oiChangePct: number | null;
  relativeVolume: number | null;
}
export interface Stability {
  firstDetectedAt: string;
  lastConfirmedAt: string;
  consecutiveScans: number;
  previousScore: number | null;
  scoreChange: number | null;
  history: Array<{ status: string; direction: string; at: string }>;
  /** Hysteresis note when the shown status differs from this scan's raw result. */
  held: string | null;
  /** Spec §21: scans vs genuinely new information. Re-scans of an identical snapshot never count as confirmations. */
  totalScans?: number;
  freshDataScans?: number;
  uniqueSnapshots?: number;
  confirmedClosedCandles?: number;
  consecutiveValid?: number;
  consecutiveFailed?: number;
  setupAgeMinutes?: number;
  lastMeaningfulUpdateAt?: string | null;
  lastClosedCandleAt?: string | null;
  snapshotId?: string;
}

/** Spec §18: independent risk assessments; overall eligibility needs every mandatory one. */
export type RiskGrade = "LOW" | "MODERATE" | "HIGH" | "BLOCKED" | "NOT_ASSESSED";
export interface RiskAssessment {
  technical: { level: RiskGrade; reasons: string[] };
  historical: { level: RiskGrade; reasons: string[] };
  execution: { level: RiskGrade; reasons: string[] };
  capital: { level: RiskGrade; reasons: string[] };
  overall: { eligible: boolean; level: RiskGrade; reasons: string[] };
}

export interface ContractInfo {
  exchange: string; contractMonth: string; expiry: string; calendarDaysToExpiry: number | null; tradingSessionsToExpiry: number | null;
  futuresPrice: number; spotPrice: number | null; previousClose: number | null; changePct: number | null; lotSize: number; tickSize: number;
  notionalValue: number; volume: number | null; openInterest: number | null; oiChange: number | null; oiChangePct: number | null;
  bid: number | null; ask: number | null; spread: number | null; spreadPct: number | null; basis: number | null; basisPct: number | null;
  rolloverPct: number | null; quoteAt: string | null; tradingStatus: string; metadataValid: boolean; metadataIssue: string | null;
}
export interface Profitability {
  /** Prices the money is calculated at; risk is also shown at the least favourable valid entry. */
  referenceEntry: number; worstEntry: number;
  targets: Array<{ target: number; level: number; grossProfit: number; charges: number; netProfit: number; netRewardRisk: number }>;
  grossLossAtStop: number; chargesAtStop: number; netLossAtStop: number; netLossAtStopWorstEntry: number;
  riskPerUnit: number; riskPerLot: number; slippageEstimate: number; slippageBps: number; note: string;
}
/**
 * BEST_NOW: inside the better half of the entry zone (nearer the stop side for the planned risk); FAIR: inside the
 * zone; WAIT_FOR_ENTRY: outside the zone - never chase, wait for price to come back; INSUFFICIENT_CAPITAL: valid setup,
 * but one lot doesn't fit this user's risk budget / margin. Prices are as of the last radar evaluation.
 */
export interface EntryTiming {
  label: "BEST_NOW" | "FAIR" | "WAIT_FOR_ENTRY" | "INSUFFICIENT_CAPITAL";
  detail: string;
  /** Price vs the zone, as a fraction of its width from the better edge (0 = best edge, 1 = worst edge, <0 / >1 outside). */
  zonePosition: number | null;
  priceAsOf: string | null;
}

export interface Eligibility {
  status: "ELIGIBLE" | "BLOCKED" | "NOT_ASSESSED";
  reasons: string[];
  capital: number | null; riskBudget: number | null; riskPerLot: number | null; riskLots: number | null;
  marginPerLot: number | null; marginIsEstimate: boolean; marginLots: number | null; permittedLots: number | null;
  notionalPerLot: number | null; openPositions: number | null; maxOpenPositions: number | null;
  /** Capital at which one lot fits both the risk per trade and the margin limit. */
  capitalForOneLot?: number | null;
  /** Spec §19: capacity is separate from permission. Final execution-eligible lots are 0 unless every mandatory check passes. */
  marginAffordableLots?: number | null;
  riskAffordableLots?: number | null;
  exposureLimitedLots?: number | null;
  capitalEligibleLots?: number | null;
  technicallyEligible?: boolean;
  executionEligibleLots?: number;
  marginSource?: string;
}

/** Spec §53 prediction response. Fields the system can't support honestly yet are null - never filled in. */
export interface FuturesPrediction {
  predictionId: string;
  instrument: string;
  segment: "INDEX" | "STOCK";
  /** Peer group from the sector service (null for indices / no read) - used for correlated-exposure checks. */
  sector?: string | null;
  /** Latest exchange announcement about this underlying in the last 24h (what was published - not a direction). */
  news?: { title: string; link: string; source: string; publishedAt: string } | null;
  /** Expected-return view per side (research; ranking only - never a gate or a promise). */
  expectancy?: { BUY: import("../calculations/expectancy.js").SideExpectancy | null; SELL: import("../calculations/expectancy.js").SideExpectancy | null };
  /** V4 market-intelligence evidence by category (research view; never a gate). */
  intelligence?: import("../calculations/intelligence.js").MarketIntelligence;
  contract: string;
  instrumentKey: string;
  expiry: string;
  signal: FuturesSignal;
  positionDirection: "LONG" | "SHORT" | null;
  strategyId: string | null;
  strategyName: string | null;
  strategyVersion: number | null;
  profile: Profile;
  status: OpportunityStatus;
  /** false: signals are shown like the options Radar's (READY at score 80+ with every check passed). */
  researchOnly: boolean;
  /** Factual: no futures strategy has been backtested yet. Not shown as a label. */
  validation: "NOT_VALIDATED";
  /** The backtest record behind this call (null when the evidence gate is off or no side was picked). */
  backtest?: BacktestEvidence | null;
  /** Spec §9: direction + status + reason codes. `signal` / `status` above stay for backward compatibility. */
  classification: Classification;
  referencePrice: number | null;
  spotPrice: number | null;
  /** Today's futures change vs the previous close (%). */
  changePct: number | null;
  /** Where it stands now, even for NO TRADE: lean, a volatility range, and the shared prediction engine's read. */
  marketView: MarketView;
  entryRange: { minimum: number | null; maximum: number | null };
  stopLoss: number | null;
  stopSource: "STRUCTURE" | "ATR" | null;
  targets: Array<{ level: number; multiple: number; note: string | null }>;
  trailingStop: { activationAtR: number; breakEvenAtR: number; atrMultiplier: number } | null;
  lotSize: number;
  /** Set per user (their capital and the Futures risk budget); null in the shared radar. */
  eligibleLots: number | null;
  /** Like options' "blocked": the signal stands, but this user can't take it (and why). Null = not blocked. */
  personalBlock: string | null;
  /** Broker margin API not integrated - not estimated rather than guessed. */
  requiredMargin: null;
  plannedRisk: number | null;
  stressedLoss: number | null;
  netRewardRisk: number | null;
  /** Scenario values for one lot after charges (deterministic, not probability-weighted). */
  scenarioPerLot: { netProfitAtTarget1: number; netProfitAtTarget2: number; netProfitAtTarget3?: number; netLossAtStop: number } | null;
  /** Net reward-to-risk after charges at T1 / T2 / T3 (net profit at the target / net loss at the stop, per lot). */
  rewardRiskByTarget?: [number, number, number] | null;
  readiness?: Readiness;
  timeframes?: TimeframeRead[];
  riskLevel?: RiskLevel;
  intel?: FuturesIntel;
  stability?: Stability;
  /** Set per request: a live v2 signal for this instrument + profile (entry pending or active). */
  activeSignal?: { id: string; signal: string; strategyId: string; lifecycle: string; entryStatus: string; entryPrice: number | null; issuedAt: string } | null;
  /** Set per request: this strategy + profile's evaluated live-signal record (hypothetical evaluations). */
  strategyHistory?: { evaluated: number; winRate: number | null; avgNetR: number | null; profitFactor: number | null; t1HitRate: number | null; maxDrawdownR: number; sampleLabel: string } | null;
  /** Set per request: estimated margin per lot (no broker margin API - an estimate) and trading days to expiry. */
  marginEstimatePerLot?: number | null;
  tradingDaysToExpiry?: number | null;
  /** Spec §5: session and data status are separate. */
  session?: { status: string; label: string; tradable: boolean };
  dataStatus?: "LIVE" | "FRESH" | "STALE" | "INCOMPLETE" | "HISTORICAL_ONLY" | "FEED_DISCONNECTED" | "INSUFFICIENT_HISTORY" | "UNAVAILABLE";
  lastQuoteAt?: string | null;
  /** Outside the session the analysis uses the last valid quote of the previous session - never actionable. */
  basedOnPreviousSession?: boolean;
  /** Spec §6 contract intelligence (from the scan's quote; spot and futures from the same snapshot). */
  contractInfo?: ContractInfo;
  /** Spec §16 per-target profitability. */
  profitability?: Profitability | null;
  /**
   * Reference levels for EVERY contract (futures prices): the nearest support below and resistance above, and the
   * typical bar range (ATR). When there's no setup but the scores lean one way, `lean` is the plan a trade in that
   * direction would use (same stop / target rules as a real plan). Reference only - never a signal, never tradable.
   */
  referenceLevels?: ReferenceLevels | null;
  /** Spec §18 ranking within the status group, with the reasons. */
  rank?: { group: number; score: number; factors: string[] };
  /** Spec §17 user-specific capital eligibility (set per request). */
  eligibility?: Eligibility;
  /** READY only, per user (Phase 11): where the price sits in the entry zone, or INSUFFICIENT_CAPITAL. Null otherwise. */
  entryTiming?: EntryTiming | null;
  /**
   * Per user (signalQuality C2-C4): whether this user may take it. Recommendations off / SELL off keep it at WATCH;
   * INSUFFICIENT_CAPITAL leaves the status alone and says what capital one lot needs (minimumCapital).
   */
  buyGate?: { allowed: boolean; reasons: Array<{ code: "FUTURES_RECOMMENDATIONS_OFF" | "FUTURES_SELL_OFF" | "INSUFFICIENT_CAPITAL"; message: string }>; minimumCapital: number | null } | null;
  /** The candidate strategy's validation record for any status (READY uses `backtest` as the gate). */
  validationEvidence?: BacktestEvidence | null;
  /** AI second check (aiSignalReview.service.ts); absent when off or not answered yet. */
  aiReview?: import("../../../services/aiSignalReview.service.js").AiReviewDto;
  /** V2.3 central validation engine: trading status of the candidate strategy (validationGate.ts). */
  centralValidation?: import("../../../services/validationGate.js").RecommendationValidation;
  /** Spec §18 separate risk assessments (set per request). */
  riskAssessment?: RiskAssessment;
  /** Last closed entry-timeframe candle the analysis used. */
  lastClosedCandleAt?: string | null;
  /** Probability-weighted outcomes need a calibrated model - null until one passes validation. */
  expectedNetPnL: null;
  expectedReturnPct: null;
  /** Policy-applied scores (0-100 under RENORMALIZE); buyMax/sellMax = the policy maximum; coverage = achievable raw points. */
  technicalScore: { buy: number; sell: number; buyMax: number; sellMax: number; coverage?: number };
  probabilities: { bullish: null; bearish: null; neutral: null; targetBeforeStop: null };
  forecastPrice: { lower: null; median: null; upper: null };
  marketRegime: { directional: DirectionalRegime; volatility: VolatilityRegime };
  oiClassification: OIClassification;
  supportingFactors: string[];
  contradictoryFactors: string[];
  missingFactors: string[];
  riskChecks: RiskCheck[];
  rejectionReasons: string[];
  strategies: StrategyResult[];
  scores: { buy: DirectionScore; sell: DirectionScore };
  forecastHorizon: string;
  expectedHoldingDuration: string;
  predictionTimestamp: string;
  validUntil: string;
  modelVersion: string;
  dataFreshness: { quoteFresh: boolean; entryBarTime: string | null };
}

export interface ReferenceLevels {
  support: number | null;
  resistance: number | null;
  atr: number | null;
  lean: null | {
    side: "BUY" | "SELL";
    entry: number;
    stopLoss: number;
    stopSource: "STRUCTURE" | "ATR";
    targets: number[];
    netProfitAtTarget1: number;
    netProfitAtTarget2: number;
    netLossAtStop: number;
  };
}
