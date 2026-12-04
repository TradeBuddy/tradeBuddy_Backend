import type { RadarConfig } from "../configurations/radar.config.js";
import type { Profile, Side } from "../strategies/types.js";
import { computeDetailedCosts } from "./costEngine.js";
import type { CandleOI } from "./types_internal.js";
import type { ExitModelId } from "./types.js";

const IST = 19_800_000;
const istDate = (t: number) => new Date(t + IST).toISOString().slice(0, 10);

export interface ExitCohortItem {
  id: string;
  symbol: string;
  profile: Profile;
  side: Side;
  lotSize: number;
  lots: number;
  fillIndex: number;
  rawEntry: number;
  stopLoss: number;
  target1: number;
  target2: number;
  target3: number;
  atr: number;
  maxHoldingBars: number;
  spreadPct: number;
  bars: CandleOI[];
  ema21AtBar?: number[];
}

export interface ExitModelResult {
  model: ExitModelId;
  description: string;
  completedTrades: number;
  openTrades: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  realisedNetPnl: number;
  unrealisedNetPnl: number;
  profitFactor: number | null;
  avgNetR: number | null;
  avgMfeR: number | null;
  avgMaeR: number | null;
  avgGivebackR: number | null;
  maxDrawdown: number;
}

const EXIT_DESCRIPTIONS: Record<ExitModelId, string> = {
  "EXIT-01": "Existing T2 or stop-loss (baseline)",
  "EXIT-02": "T1 (1R) or stop-loss",
  "EXIT-03": "Structure-based target (T1.5 / nearest 1.5R) or stop-loss",
  "EXIT-04": "ATR trailing stop (breakeven at 1R, trail 1.5x ATR)",
  "EXIT-05": "Breakeven protection (stop to entry at 1R, target T2)",
  "EXIT-06": "Time-based exit (50% of max holding horizon)",
  "EXIT-07": "Trend invalidation (close crosses entry EMA21 or stop/T2)",
};

/** Evaluates EXIT-01..EXIT-07 on the exact same initial filled signal cohort (V3 §12). */
export function evaluateExitModels(
  cohort: ExitCohortItem[],
  chargesCfg: RadarConfig["charges"],
  slippageBps = 2
): ExitModelResult[] {
  const models: ExitModelId[] = ["EXIT-01", "EXIT-02", "EXIT-03", "EXIT-04", "EXIT-05", "EXIT-06", "EXIT-07"];

  return models.map((model) => {
    let completed = 0;
    let open = 0;
    let wins = 0;
    let losses = 0;
    let realisedNet = 0;
    let unrealisedNet = 0;
    let winSum = 0;
    let lossSum = 0;
    let rSum = 0;
    let mfeSum = 0;
    let maeSum = 0;
    let givebackSum = 0;
    let peak = 0;
    let equity = 0;
    let maxDd = 0;

    for (const item of cohort) {
      const dir = item.side === "BUY" ? 1 : -1;
      const qty = item.lotSize * item.lots;
      const risk = Math.abs(item.rawEntry - item.stopLoss);
      if (!(risk > 0)) continue;

      let activeStop = item.stopLoss;
      const target =
        model === "EXIT-02"
          ? item.target1
          : model === "EXIT-03"
            ? item.rawEntry + dir * 1.5 * risk
            : item.target2;
      const maxBars = model === "EXIT-06" ? Math.max(2, Math.floor(item.maxHoldingBars * 0.5)) : item.maxHoldingBars;

      let exitPrice: number | null = null;
      let mfe = 0;
      let mae = 0;
      const bars = item.bars;

      for (let j = item.fillIndex; j < bars.length; j++) {
        const b = bars[j];
        if (j > item.fillIndex && dir * (b.open - activeStop) <= 0) {
          exitPrice = b.open;
          break;
        }
        mfe = Math.max(mfe, (dir * ((dir === 1 ? b.high : b.low) - item.rawEntry)) / risk);
        mae = Math.max(mae, (-dir * ((dir === 1 ? b.low : b.high) - item.rawEntry)) / risk);

        const stopHit = dir === 1 ? b.low <= activeStop : b.high >= activeStop;
        const targetHit = dir === 1 ? b.high >= target : b.low <= target;

        if (stopHit) {
          exitPrice = activeStop;
          break;
        }
        if (targetHit && model !== "EXIT-04") {
          exitPrice = target;
          break;
        }

        if (model === "EXIT-05" && mfe >= 1) {
          activeStop = dir === 1 ? Math.max(activeStop, item.rawEntry) : Math.min(activeStop, item.rawEntry);
        }
        if (model === "EXIT-04" && mfe >= 1) {
          const trail = dir === 1 ? b.close - 1.5 * item.atr : b.close + 1.5 * item.atr;
          activeStop = dir === 1 ? Math.max(activeStop, item.rawEntry, trail) : Math.min(activeStop, item.rawEntry, trail);
        }
        if (model === "EXIT-07" && item.ema21AtBar && item.ema21AtBar[j] !== undefined && j > item.fillIndex) {
          const emaVal = item.ema21AtBar[j];
          if (dir * (b.close - emaVal) < 0) {
            exitPrice = b.close;
            break;
          }
        }

        const nextIsNewDay = j + 1 < bars.length && istDate(bars[j + 1].time) !== istDate(b.time);
        if (item.profile === "INTRADAY" && nextIsNewDay) {
          exitPrice = b.close;
          break;
        }
        if (j - item.fillIndex + 1 >= maxBars) {
          exitPrice = b.close;
          break;
        }
      }

      const lastClose = bars[bars.length - 1].close;
      const isCompleted = exitPrice !== null;
      const rawExit = isCompleted ? exitPrice! : lastClose;
      const { breakdown } = computeDetailedCosts(item.side, item.rawEntry, rawExit, qty, chargesCfg, slippageBps, item.spreadPct);

      if (isCompleted) {
        completed++;
        realisedNet += breakdown.netPnl;
        if (breakdown.netPnl > 0) {
          wins++;
          winSum += breakdown.netPnl;
        } else if (breakdown.netPnl < 0) {
          losses++;
          lossSum += Math.abs(breakdown.netPnl);
        }
        const rMult = breakdown.netPnl / (risk * qty);
        rSum += rMult;
        mfeSum += mfe;
        maeSum += mae;
        givebackSum += Math.max(0, mfe - rMult);
        equity += breakdown.netPnl;
        peak = Math.max(peak, equity);
        maxDd = Math.max(maxDd, peak - equity);
      } else {
        open++;
        unrealisedNet += breakdown.netPnl;
      }
    }

    return {
      model,
      description: EXIT_DESCRIPTIONS[model],
      completedTrades: completed,
      openTrades: open,
      wins,
      losses,
      winRatePct: completed > 0 ? Math.round((wins / completed) * 1000) / 10 : null,
      realisedNetPnl: Math.round(realisedNet),
      unrealisedNetPnl: Math.round(unrealisedNet),
      profitFactor: lossSum > 0 ? Math.round((winSum / lossSum) * 100) / 100 : null,
      avgNetR: completed > 0 ? Math.round((rSum / completed) * 1000) / 1000 : null,
      avgMfeR: completed > 0 ? Math.round((mfeSum / completed) * 1000) / 1000 : null,
      avgMaeR: completed > 0 ? Math.round((maeSum / completed) * 1000) / 1000 : null,
      avgGivebackR: completed > 0 ? Math.round((givebackSum / completed) * 1000) / 1000 : null,
      maxDrawdown: Math.round(maxDd),
    };
  });
}
