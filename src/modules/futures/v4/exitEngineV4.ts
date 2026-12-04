import type { RadarConfig } from "../configurations/radar.config.js";
import type { Profile, Side } from "../strategies/types.js";
import type { ContractMonth, FuturesSegment } from "../types/marketData.types.js";
import type { CandleOI } from "../v3/types_internal.js";
import { computeCanonicalAccounting } from "./canonicalLedger.js";
import {
  V4_FROZEN_CONFIG,
  type BreakoutOutcomeClass,
  type CanonicalTradeRecord,
  type EntryModelV4Id,
  type ExitModelV4Id,
} from "./types.js";

const IST = 19_800_000;
const istDate = (t: number) => new Date(t + IST).toISOString().slice(0, 10);
const round2 = (v: number) => Math.round(v * 100) / 100;

export interface SignalCohortItemV4 {
  id: string;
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
  signalTime: number;
  fillIndex: number;
  rawEntry: number;
  initialStopLoss: number;
  target1: number;
  target2: number;
  target3: number;
  structureTarget: number | null;
  atr: number;
  baselineAtr: number | null;
  maxHoldingBars: number;
  spreadPct: number;
  slippageBps: number;
  confidence: number;
  regime: string;
  volatilityRegime: string;
  rvol: number | null;
  oiAvailable: boolean;
  breakoutClass: BreakoutOutcomeClass | null;
  bars: CandleOI[];
  ema21Series?: number[];
}

export interface AtrVerificationReport {
  totalTrades: number;
  monotoneViolations: number;
  lookAheadViolations: number;
  ambiguousBarCount: number;
  gapExitCount: number;
  buyCount: number;
  sellCount: number;
  buyNetPnl: number;
  sellNetPnl: number;
  passed: boolean;
}

/**
 * Simulates a single trade under one of EXIT-01..EXIT-10 using strict causal bar-by-bar rules.
 * - No future candle leakage: trailing stop updates at bar `j` close apply starting bar `j+1`.
 * - Conservative same-candle ambiguity: stop check runs BEFORE activation/target on the same bar.
 * - Overnight gaps: if `b.open` is beyond `activeStop`, fills at `b.open` (`gapExit = true`).
 * - Net breakeven includes round-trip statutory + spread + slippage cost per unit.
 */
export function simulateSingleExitV4(
  item: SignalCohortItemV4,
  exitModel: ExitModelV4Id,
  chargesCfg: RadarConfig["charges"],
  now: number
): { trade: CanonicalTradeRecord; monotoneViolation: boolean } {
  const dir = item.side === "BUY" ? 1 : -1;
  const qty = item.lotSize;
  const risk = Math.abs(item.rawEntry - item.initialStopLoss);

  // Estimate per-unit round-trip execution cost so breakeven covers charges + spread + slippage
  const estSample = computeCanonicalAccounting(
    item.side,
    item.rawEntry,
    item.rawEntry,
    qty,
    chargesCfg,
    item.slippageBps,
    item.spreadPct
  );
  const costPerUnit = qty > 0 ? estSample.totalExecutionCost / qty : 0;
  const netBreakevenPrice = round2(item.rawEntry + dir * costPerUnit);

  let activeStop = item.initialStopLoss;
  let monotoneViolation = false;
  let activated = false;
  let peakFavourable = item.rawEntry;

  const volRatio =
    item.baselineAtr && item.baselineAtr > 0
      ? Math.max(0.75, Math.min(1.5, item.atr / item.baselineAtr))
      : 1.0;

  const target: number | null =
    exitModel === "EXIT-02"
      ? item.target1
      : exitModel === "EXIT-03"
        ? item.structureTarget ?? item.target2
        : exitModel === "EXIT-04" || exitModel === "EXIT-08" || exitModel === "EXIT-09"
          ? null // pure trailing exits
          : exitModel === "EXIT-10"
            ? round2(item.rawEntry + dir * (2.0 * volRatio) * risk)
            : item.target2;

  const maxBars = exitModel === "EXIT-06" ? Math.max(2, Math.floor(item.maxHoldingBars * 0.5)) : item.maxHoldingBars;
  const bars = item.bars;

  let exitPrice: number | null = null;
  let exitIndex: number | null = null;
  let exitReason = "OPEN_POSITION";
  let gapExit = false;
  let ambiguousBar = false;
  let mfe = 0;
  let mae = 0;
  let barsToFavourable: number | null = null;
  let barsToInvalidation: number | null = null;

  for (let j = item.fillIndex; j < bars.length; j++) {
    const b = bars[j];
    const barNum = j - item.fillIndex;

    // 1. Overnight / open gap check against activeStop (only after fill bar)
    if (j > item.fillIndex && dir * (b.open - activeStop) <= 0) {
      exitPrice = b.open;
      exitIndex = j;
      exitReason = activated ? "TRAIL_GAP_STOP" : "GAP_STOP";
      gapExit = true;
      break;
    }

    // 2. Conservative stop check BEFORE target/trailing activation on same bar
    const stopHit = dir === 1 ? b.low <= activeStop : b.high >= activeStop;
    const targetHit = target !== null && (dir === 1 ? b.high >= target : b.low <= target);

    const barMfe = (dir * ((dir === 1 ? b.high : b.low) - item.rawEntry)) / risk;
    const barMae = (-dir * ((dir === 1 ? b.low : b.high) - item.rawEntry)) / risk;
    if (barMfe >= 0.5 && barsToFavourable === null) barsToFavourable = barNum;
    if (stopHit && barsToInvalidation === null) barsToInvalidation = barNum;

    if (stopHit) {
      if (targetHit || (exitModel === "EXIT-04" && !activated && barMfe >= V4_FROZEN_CONFIG.atrTrailActivationR)) {
        ambiguousBar = true;
      }
      exitPrice = activeStop;
      exitIndex = j;
      exitReason = ambiguousBar ? "AMBIGUOUS_STOP" : activated ? "TRAILING_STOP" : "STOP";
      break;
    }

    mfe = Math.max(mfe, barMfe);
    mae = Math.max(mae, barMae);
    peakFavourable = dir === 1 ? Math.max(peakFavourable, b.high) : Math.min(peakFavourable, b.low);

    if (targetHit && target !== null) {
      exitPrice = target;
      exitIndex = j;
      exitReason = "TARGET";
      break;
    }

    // 3. Trend invalidation (EXIT-07) after fill bar
    if (exitModel === "EXIT-07" && j > item.fillIndex && item.ema21Series && Number.isFinite(item.ema21Series[j])) {
      if (dir * (b.close - item.ema21Series[j]) < 0) {
        exitPrice = b.close;
        exitIndex = j;
        exitReason = "TREND_INVALIDATION";
        break;
      }
    }

    // 4. Intraday session-end & max-holding time exit
    const nextIsNewDay = j + 1 < bars.length && istDate(bars[j + 1].time) !== istDate(b.time);
    if (item.profile === "INTRADAY" && nextIsNewDay && (j + 1 < bars.length || istDate(b.time) !== istDate(now))) {
      exitPrice = b.close;
      exitIndex = j;
      exitReason = "SESSION_END";
      break;
    }
    if (barNum + 1 >= maxBars) {
      exitPrice = b.close;
      exitIndex = j;
      exitReason = "TIME";
      break;
    }

    // 5. Causal trailing stop update at bar `j` CLOSE (applies only from bar `j+1` onward!)
    const prevStop = activeStop;
    let candidateStop = activeStop;

    if (exitModel === "EXIT-04" && mfe >= V4_FROZEN_CONFIG.atrTrailActivationR) {
      activated = true;
      const trail = b.close - dir * V4_FROZEN_CONFIG.atrTrailDistanceMultiple * item.atr;
      candidateStop = dir === 1 ? Math.max(activeStop, netBreakevenPrice, trail) : Math.min(activeStop, netBreakevenPrice, trail);
    } else if ((exitModel === "EXIT-05" || exitModel === "EXIT-10") && mfe >= 1.0) {
      activated = true;
      candidateStop = dir === 1 ? Math.max(activeStop, netBreakevenPrice) : Math.min(activeStop, netBreakevenPrice);
    } else if (exitModel === "EXIT-08") {
      const startLook = Math.max(0, j - V4_FROZEN_CONFIG.chandelierLookback + 1);
      let extreme = dir === 1 ? -Infinity : Infinity;
      for (let q = startLook; q <= j; q++) {
        extreme = dir === 1 ? Math.max(extreme, bars[q].high) : Math.min(extreme, bars[q].low);
      }
      const chand = extreme - dir * V4_FROZEN_CONFIG.chandelierAtrMultiple * item.atr;
      if (dir * (chand - item.initialStopLoss) > 0) activated = true;
      candidateStop = dir === 1 ? Math.max(activeStop, chand) : Math.min(activeStop, chand);
    } else if (exitModel === "EXIT-09" && mfe >= 0.5) {
      activated = true;
      const hfpTrail = peakFavourable - dir * 1.5 * risk;
      candidateStop = dir === 1 ? Math.max(activeStop, hfpTrail) : Math.min(activeStop, hfpTrail);
    }

    if (dir * (candidateStop - prevStop) < -1e-9) {
      monotoneViolation = true;
    } else {
      activeStop = round2(candidateStop);
    }
  }

  const lastClose = bars[bars.length - 1].close;
  const isCompleted = exitPrice !== null && exitIndex !== null;
  const rawExit = isCompleted ? exitPrice! : lastClose;
  const accounting = computeCanonicalAccounting(
    item.side,
    item.rawEntry,
    rawExit,
    qty,
    chargesCfg,
    item.slippageBps,
    item.spreadPct
  );
  const initRiskRupees = Math.abs(accounting.entryFillPrice - item.initialStopLoss) * qty;
  const rMultiple = isCompleted && initRiskRupees > 0 ? Math.round((accounting.netPnl / initRiskRupees) * 1000) / 1000 : null;

  const trade: CanonicalTradeRecord = {
    id: `${exitModel}-${item.id}`,
    exitModel,
    entryModel: item.entryModel,
    profile: item.profile,
    strategyId: item.strategyId,
    strategyName: item.strategyName,
    side: item.side,
    symbol: item.symbol,
    segment: item.segment,
    sector: item.sector,
    contractKey: item.contractKey,
    contractSymbol: item.contractSymbol,
    contractMonth: item.contractMonth,
    contractExpiry: item.contractExpiry,
    lotSize: item.lotSize,
    lots: 1,
    signalTime: item.signalTime,
    entryTime: bars[item.fillIndex].time,
    exitTime: isCompleted ? bars[exitIndex!].time : null,
    initialStopLoss: round2(item.initialStopLoss),
    finalTrailingStopLoss: round2(activeStop),
    target1: round2(item.target1),
    target2: round2(item.target2),
    target3: round2(item.target3),
    lifecycle: isCompleted ? "COMPLETED" : "OPEN",
    exitReason,
    ambiguousBar,
    gapExit,
    accounting,
    realisedPnl: isCompleted ? accounting.netPnl : 0,
    unrealisedPnl: isCompleted ? 0 : accounting.netPnl,
    rMultiple,
    mfeR: Math.round(mfe * 1000) / 1000,
    maeR: Math.round(mae * 1000) / 1000,
    givebackR: isCompleted && rMultiple !== null ? Math.round(Math.max(0, mfe - rMultiple) * 1000) / 1000 : null,
    barsToFavourable,
    barsToInvalidation,
    holdingBars: (isCompleted ? exitIndex! : bars.length - 1) - item.fillIndex + 1,
    confidence: item.confidence,
    regime: item.regime,
    volatilityRegime: item.volatilityRegime,
    atr: item.atr,
    rvol: item.rvol,
    oiAvailable: item.oiAvailable,
    breakoutClass: item.breakoutClass,
  };

  return { trade, monotoneViolation };
}

export function verifyAtrTrailingCohort(
  cohort: SignalCohortItemV4[],
  chargesCfg: RadarConfig["charges"],
  now: number
): { trades: CanonicalTradeRecord[]; verification: AtrVerificationReport } {
  const trades: CanonicalTradeRecord[] = [];
  let monotoneViolations = 0;
  let lookAheadViolations = 0;
  let ambiguousBarCount = 0;
  let gapExitCount = 0;
  let buyCount = 0;
  let sellCount = 0;
  let buyNetPnl = 0;
  let sellNetPnl = 0;

  for (const item of cohort) {
    const { trade, monotoneViolation } = simulateSingleExitV4(item, "EXIT-04", chargesCfg, now);
    trades.push(trade);
    if (monotoneViolation) monotoneViolations++;
    if (trade.entryTime !== null && trade.entryTime < trade.signalTime) lookAheadViolations++;
    if (trade.ambiguousBar) ambiguousBarCount++;
    if (trade.gapExit) gapExitCount++;
    if (trade.lifecycle === "COMPLETED") {
      if (trade.side === "BUY") {
        buyCount++;
        buyNetPnl += trade.realisedPnl;
      } else {
        sellCount++;
        sellNetPnl += trade.realisedPnl;
      }
    }
  }

  return {
    trades,
    verification: {
      totalTrades: trades.length,
      monotoneViolations,
      lookAheadViolations,
      ambiguousBarCount,
      gapExitCount,
      buyCount,
      sellCount,
      buyNetPnl: Math.round(buyNetPnl),
      sellNetPnl: Math.round(sellNetPnl),
      passed: monotoneViolations === 0 && lookAheadViolations === 0,
    },
  };
}
