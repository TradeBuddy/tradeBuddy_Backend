import type { Profile, Side } from "../strategies/types.js";
import type { ContractMonth, FuturesSegment } from "../types/marketData.types.js";

export type TradeLifecycleStatus =
  | "COMPLETED"
  | "OPEN"
  | "EXPIRED"
  | "UNTRIGGERED"
  | "INVALIDATED"
  | "INSUFFICIENT_DATA";

export type RejectionCategory =
  | "TREND_MISMATCH"
  | "INSUFFICIENT_OI"
  | "SCORE_BELOW_REQUIREMENT"
  | "MARKET_REGIME_MISMATCH"
  | "NIFTY_TREND_FILTER"
  | "RISK_REJECTION"
  | "MISSING_DATA"
  | "STRATEGY_CONDITIONS_FAILED";

export type CostScenarioId = "COST-01" | "COST-02" | "COST-03" | "COST-04" | "COST-05" | "COST-06";
export type ExitModelId = "EXIT-01" | "EXIT-02" | "EXIT-03" | "EXIT-04" | "EXIT-05" | "EXIT-06" | "EXIT-07";
export type PortfolioCapitalId = "P01" | "P02" | "P03" | "P04" | "P05" | "P06" | "P07";
export type PortfolioStrategyId =
  | "PORT-01"
  | "PORT-02"
  | "PORT-03"
  | "PORT-04"
  | "PORT-05"
  | "PORT-06"
  | "PORT-07"
  | "PORT-08";

export type RankingMethodId = "TECH_SCORE" | "HISTORICAL_EXPECTANCY" | "COMPOSITE_QUALITY";

export interface DetailedCostBreakdown {
  grossPnl: number;
  brokerage: number;
  stt: number;
  gst: number;
  exchangeCharges: number;
  stampDuty: number;
  sebiCharges: number;
  bidAskSpreadCost: number;
  slippageCost: number;
  totalCharges: number;
  netPnl: number;
}

export interface QualityFactors {
  trendAlignment: number | null; // -1..1 or 0..100
  oiStrength: number | null;
  entryQuality: number | null;
  marketStructure: number | null;
  volatility: number | null;
  liquidity: number | null;
  historicalExpectancy: number | null;
  sectorAlignment: number | null;
  transactionCostImpact: number | null; // estimated cost as % of initial risk
}

export interface V3TradeRecord {
  id: string;
  model: "M1" | "M2" | "M3" | "M4";
  profile: Profile;
  strategyId: string;
  strategyName: string;
  side: Side;
  symbol: string;
  segment: FuturesSegment;
  sector: string;
  contractKey: string;
  contractSymbol: string;
  contractMonth: ContractMonth;
  contractExpiry: string;
  lotSize: number;
  lots: number;
  signalTime: number;
  entryTime: number | null;
  exitTime: number | null;
  entryPrice: number | null;
  exitPrice: number | null;
  stopLoss: number;
  target1: number;
  target2: number;
  target3: number;
  lifecycle: TradeLifecycleStatus;
  exitReason: string;
  realisedPnl: number;
  unrealisedPnl: number;
  costs: DetailedCostBreakdown;
  rMultiple: number | null;
  mfeR: number;
  maeR: number;
  givebackR: number | null;
  holdingBars: number;
  confidence: number;
  regime: string;
  basisAtSignal: number | null;
  spreadPct: number | null;
  quality: QualityFactors;
}

export interface ValidationRequirementsV3 {
  minCompletedTrades: number;
  minProfitFactor: number;
  minNetExpectancy: number;
  minAvgNetR: number;
  minProfitableWindowsPct: number;
  walkForwardWindows: number;
  minForwardTrades: number;
  minDataCoveragePct: number;
  maxDrawdownPct: number;
  referenceCapital: number;
}

export const V3_VALIDATION_STANDARDS: ValidationRequirementsV3 = {
  minCompletedTrades: 100,
  minProfitFactor: 1.3,
  minNetExpectancy: 0,
  minAvgNetR: 0,
  minProfitableWindowsPct: 70,
  walkForwardWindows: 6,
  minForwardTrades: 30,
  minDataCoveragePct: 95,
  maxDrawdownPct: 25,
  referenceCapital: 500_000,
};
