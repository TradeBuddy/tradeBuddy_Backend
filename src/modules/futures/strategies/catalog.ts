import { FUT01, FUT02, FUT03, FUT04, FUT05, FUT06, P0_STRATEGIES } from "./p0.strategies.js";
import { RESEARCH_STRATEGIES } from "./research.strategies.js";
import type { StrategyMeta, StrategyPlugin } from "./types.js";

/**
 * The full Futures strategy catalogue (spec §6): the six production strategies plus the research candidates.
 * Which ones run is decided by the radar config's `enabledStrategies` (research candidates are off by default).
 */

const exit = "Stop at the strategy's structural level (ATR fallback); targets at 1R / 2R / 3R after charges; time and session exits per profile";
const P0_META: Record<string, StrategyMeta> = {
  "FUT-01": { stage: "PRODUCTION", requiredIndicators: ["EMA21/50", "ADX/DMI", "RSI", "RVOL"], mandatoryConditions: ["Primary and confirmation trends agree", "EMA21 vs EMA50 with the side", "Price beyond EMA21", "RSI 55-75 (BUY) / 25-45 (SELL)", "ADX trending"], optionalConfirmations: ["Volume", "OI build-up"], rejectionConditions: ["Opposing OI build-up", "No room to the next zone"], compatibleRegimes: ["STRONG / WEAK trend with the side"], incompatibleRegimes: ["RANGE_BOUND", "opposite trend"], entryRule: "Next bar inside the entry range", exitRule: exit },
  "FUT-02": { stage: "PRODUCTION", requiredIndicators: ["Daily + intraday OI classification", "Trend", "RVOL"], mandatoryConditions: ["Long build-up (BUY) / short build-up (SELL)", "Trend agrees"], optionalConfirmations: ["Intraday OI persistence", "Basis"], rejectionConditions: ["OI unavailable"], compatibleRegimes: ["trending"], incompatibleRegimes: ["opposite trend"], entryRule: "Next bar inside the entry range", exitRule: exit, liveOnlyInputs: ["open interest"] },
  "FUT-03": { stage: "PRODUCTION", requiredIndicators: ["EMA21/50", "Swings", "RSI"], mandatoryConditions: ["Established trend", "Pullback to EMA / structure", "Trend structure preserved", "Continuation candle"], optionalConfirmations: ["Volume dry-up then expansion"], rejectionConditions: ["Structure broken"], compatibleRegimes: ["STRONG / WEAK trend with the side"], incompatibleRegimes: ["RANGE_BOUND"], entryRule: "Next bar after the continuation candle", exitRule: exit },
  "FUT-04": { stage: "PRODUCTION", requiredIndicators: ["Consolidation / resistance", "RVOL", "ATR"], mandatoryConditions: ["Confirmed resistance", "Close above it", "Volume"], optionalConfirmations: ["Retest"], rejectionConditions: ["Too little room above"], compatibleRegimes: ["RANGE_BOUND", "VOLATILITY_COMPRESSION", "uptrend"], incompatibleRegimes: ["Strong downtrend"], entryRule: "Next bar inside the entry range", exitRule: exit },
  "FUT-05": { stage: "PRODUCTION", requiredIndicators: ["Consolidation / support", "RVOL", "ATR"], mandatoryConditions: ["Confirmed support", "Close below it", "Volume"], optionalConfirmations: ["Retest"], rejectionConditions: ["Too little room below"], compatibleRegimes: ["RANGE_BOUND", "VOLATILITY_COMPRESSION", "downtrend"], incompatibleRegimes: ["Strong uptrend"], entryRule: "Next bar inside the entry range", exitRule: exit },
  "FUT-06": { stage: "PRODUCTION", requiredIndicators: ["Session VWAP", "VWAP slope", "RSI", "RVOL"], mandatoryConditions: ["Price on the side's side of VWAP", "VWAP sloping with the side", "Pullback to VWAP and rejection", "RSI with the side"], optionalConfirmations: [], rejectionConditions: ["No volume (index spot)"], compatibleRegimes: ["intraday trend"], incompatibleRegimes: ["RANGE_BOUND"], entryRule: "Next bar inside the entry range", exitRule: exit },
};
for (const s of [FUT01, FUT02, FUT03, FUT04, FUT05, FUT06]) s.meta ??= P0_META[s.id];

export const ALL_STRATEGIES: StrategyPlugin[] = [...P0_STRATEGIES, ...RESEARCH_STRATEGIES];
export const STRATEGY_IDS = ALL_STRATEGIES.map((s) => s.id) as [string, ...string[]];
