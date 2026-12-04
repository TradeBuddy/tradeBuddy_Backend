import type { Profile, Side } from "../strategies/types.js";
import type { ContractMonth, FuturesSegment } from "../types/marketData.types.js";

export type ExitModelV4Id =
  | "EXIT-01"
  | "EXIT-02"
  | "EXIT-03"
  | "EXIT-04"
  | "EXIT-05"
  | "EXIT-06"
  | "EXIT-07"
  | "EXIT-08"
  | "EXIT-09"
  | "EXIT-10";

export type EntryModelV4Id = "ENTRY-01" | "ENTRY-02" | "ENTRY-03" | "ENTRY-04" | "ENTRY-05" | "ENTRY-06";

export type BreakoutOutcomeClass = "SUCCESSFUL" | "FAILED" | "WEAK" | "EXTENDED" | "UNCONFIRMED";

export type ExperimentV4Id =
  | "EXP-01"
  | "EXP-02"
  | "EXP-03"
  | "EXP-04"
  | "EXP-05"
  | "EXP-06"
  | "EXP-07"
  | "EXP-08"
  | "EXP-09"
  | "EXP-10";

export type StressTestV4Id =
  | "STRESS-01"
  | "STRESS-02"
  | "STRESS-03"
  | "STRESS-04"
  | "STRESS-05"
  | "STRESS-06"
  | "STRESS-07"
  | "STRESS-08";

export type TradeLifecycleV4 = "COMPLETED" | "OPEN" | "UNTRIGGERED" | "INVALIDATED" | "INSUFFICIENT_DATA";

export interface CanonicalExecutionAccounting {
  rawEntryPrice: number;
  rawExitPrice: number;
  entryFillPrice: number;
  exitFillPrice: number;
  grossPnl: number; // Direction * (rawExitPrice - rawEntryPrice) * qty
  statutoryCharges: number; // Brokerage + STT + Exchange + SEBI + Stamp + GST
  spreadCost: number;
  slippageCost: number;
  totalExecutionCost: number; // statutoryCharges + spreadCost + slippageCost
  netPnl: number; // grossPnl - totalExecutionCost (no double counting)
}

export interface CanonicalTradeRecord {
  id: string;
  exitModel: ExitModelV4Id;
  entryModel: EntryModelV4Id;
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
  initialStopLoss: number;
  finalTrailingStopLoss: number;
  target1: number;
  target2: number;
  target3: number;
  lifecycle: TradeLifecycleV4;
  exitReason: string;
  ambiguousBar: boolean;
  gapExit: boolean;
  accounting: CanonicalExecutionAccounting;
  realisedPnl: number;
  unrealisedPnl: number;
  rMultiple: number | null;
  mfeR: number;
  maeR: number;
  givebackR: number | null;
  barsToFavourable: number | null;
  barsToInvalidation: number | null;
  holdingBars: number;
  confidence: number;
  regime: string;
  volatilityRegime: string;
  atr: number;
  rvol: number | null;
  oiAvailable: boolean;
  breakoutClass: BreakoutOutcomeClass | null;
}

export const V4_FROZEN_CONFIG = {
  version: "futures-v4-research-frozen-2026-12-01",
  baselineSlippageBps: 2,
  defaultSpreadPct: 0.02,
  atrTrailActivationR: 1.0,
  atrTrailDistanceMultiple: 1.5,
  chandelierLookback: 22,
  chandelierAtrMultiple: 2.5,
  portfolioConstraints: {
    riskPerTradePct: 0.25,
    maxLotsPerPosition: 1,
    maxOpenPositions: 3,
    maxMarginUtilizationPct: 50,
    estimatedMarginPctOfNotional: 20,
    dailyLossLimitPct: 1.0,
    weeklyLossLimitPct: 2.5,
  },
  validationStandards: {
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
  },
} as const;
