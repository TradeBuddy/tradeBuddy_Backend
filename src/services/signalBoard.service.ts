import { env } from "../config/env.js";
import * as radarService from "./radar.service.js";
import type { TraderType } from "@prisma/client";
import { getAllProvenStrategies, hasAnyVerdict, horizonForTraderType, TRADER_TYPE_HORIZON, validationRunStatus } from "./strategyEvidence.service.js";
import { validationGateMode } from "./validationGate.js";
import { getCurrentTick } from "./market.service.js";
import { keyForUnderlyingSymbol } from "./instrumentRegistry.js";
import { strategyBias } from "./strategyCatalog.js";
import type { IndicatorReadDto } from "./indicatorRead.js";
import { entryShortDelta } from "./lockedTradeRules.js";
import { indicatorGateOn, indicatorReadFor, isBuyableState, liveTrend, signalChecks, type SignalCheck, type Trend } from "./autoPilot.service.js";

/**
 * The admin signal board: for each underlying, the radar's setups next to the TradingView indicator read and today's
 * trend, with every check auto-pilot applies before buying - so what it would buy, and why it would not, is visible.
 * Uses the same checks as auto-pilot (signalChecks); the shared radar scan, not any one user's.
 */

export interface SignalBoardSetup {
  strategy: string;
  leans: string;
  radarStatus: string;
  recommendationState: string | null;
  confidenceScore: number;
  maxLoss: number | null;
  maxProfit: number | null;
  /** The radar rates it actionable now (READY / about to confirm). */
  radarReady: boolean;
  checks: SignalCheck[];
  /** radarReady and every check passes - auto-pilot would buy it (subject to each account's own limits). */
  autoPilotWouldBuy: boolean;
}

export interface SignalBoardSymbol {
  symbol: string;
  price: number | null;
  trendToday: Trend | null;
  indicators: IndicatorReadDto | null;
  prediction: { direction: string; probabilityUp: number; directionConfidence: number } | null;
  setups: SignalBoardSetup[];
  /** One line: what auto-pilot would do on this symbol now. */
  verdict: string;
}

export interface SignalBoard {
  asOf: string;
  radarData: string;
  marketTrend: Trend | null;
  checksOn: { provenEdge: boolean; trend: boolean; radarAndIndicators: boolean };
  /** The trader type the checks are shown for (null = no type) and its backtest holding period. */
  traderType: TraderType | null;
  horizonDays: number;
  /** For that holding period: strategies with a proven edge on indices and on stocks (null = gate off). */
  provenStrategies: { INDEX: string[]; STOCK: string[] } | null;
  /** False until a backtest run has stored verdicts - auto-pilot buys nothing until then. */
  verdictsStored: boolean;
  /** The on-demand backtest run, if one is going or has finished since the server started. */
  backtestRun: ReturnType<typeof validationRunStatus>;
  /** Every trader type: its holding period and the strategies proven for it, per scope. */
  provenByTraderType: Array<{ traderType: TraderType; horizonDays: number; INDEX: string[]; STOCK: string[] }>;
  symbols: SignalBoardSymbol[];
}

export const DEFAULT_BOARD_SYMBOLS = ["NIFTY", "BANKNIFTY", "SENSEX"];

export async function getSignalBoard(symbols: string[] = DEFAULT_BOARD_SYMBOLS, traderType: TraderType | null = null, now = Date.now()): Promise<SignalBoard> {
  const wanted = symbols.map((s) => s.trim().toUpperCase()).filter(Boolean);
  const horizonDays = horizonForTraderType(traderType);
  const [radar, all, verdictsStored] = await Promise.all([radarService.getRadarSummary(), getAllProvenStrategies(), hasAnyVerdict().catch(() => false)]);
  const sorted = (set: Set<string> | undefined) => [...(set ?? [])].sort();
  const forHorizon = all.get(horizonDays) ?? { INDEX: new Set<string>(), STOCK: new Set<string>() };
  const needsProof = env.autoPilot.requireProvenEdge && validationGateMode() !== "TODAY";
  const proven = needsProof ? forHorizon : null;
  const marketTrend = liveTrend("NIFTY", now);

  const out: SignalBoardSymbol[] = [];
  for (const symbol of wanted) {
    const key = keyForUnderlyingSymbol(symbol);
    const trendToday = liveTrend(symbol, now);
    const indicators = await indicatorReadFor(symbol);
    const opps = radar.topOpportunities.filter((opp) => opp.underlyingSymbol.toUpperCase() === symbol);
    const withPrediction = opps.find((opp) => opp.prediction);
    const prediction = withPrediction?.prediction
      ? { direction: withPrediction.prediction.direction, probabilityUp: withPrediction.prediction.probabilityUp, directionConfidence: withPrediction.prediction.directionConfidence }
      : null;
    const ctx = {
      allowedStrategies: proven,
      horizonDays,
      trends: env.autoPilot.requireTrend ? new Map([[symbol, trendToday]]) : undefined,
      marketTrend,
      indicatorScores: indicatorGateOn() ? new Map([[symbol, indicators?.score ?? null]]) : undefined,
    };
    const setups = opps.map((opp): SignalBoardSetup => {
      const checks = signalChecks({ symbol, strategy: opp.strategy, maxLoss: opp.maxLoss, maxProfit: opp.maxProfit, prediction: opp.prediction ?? null, shortDelta: entryShortDelta(opp) }, ctx);
      const radarReady = isBuyableState(opp.recommendationState, opp.status);
      return {
        strategy: opp.strategy,
        leans: strategyBias(opp.strategy),
        radarStatus: opp.status,
        recommendationState: opp.recommendationState ?? null,
        confidenceScore: opp.confidenceScore,
        maxLoss: opp.maxLoss,
        maxProfit: opp.maxProfit,
        radarReady,
        checks,
        autoPilotWouldBuy: radarReady && checks.every((check) => check.pass),
      };
    });
    const buy = setups.find((setup) => setup.autoPilotWouldBuy);
    const firstFail = setups.flatMap((setup) => setup.checks.filter((check) => !check.pass).map((check) => `${setup.strategy}: ${check.detail}`))[0];
    const verdict = buy
      ? `BUY ${buy.strategy}`
      : setups.length === 0
        ? "No setup on the radar"
        : !setups.some((setup) => setup.radarReady)
          ? "WAIT - no setup is READY on the radar"
          : `NO TRADE - ${firstFail ?? "checks not met"}`;
    out.push({ symbol, price: key ? (getCurrentTick(key)?.ltp ?? null) : null, trendToday, indicators, prediction, setups, verdict });
  }

  return {
    asOf: new Date(now).toISOString(),
    radarData: radar.dataStatus ?? (radar.isMarketOpen ? "LIVE" : "MARKET_CLOSED"),
    marketTrend,
    checksOn: { provenEdge: needsProof, trend: env.autoPilot.requireTrend, radarAndIndicators: indicatorGateOn() },
    traderType,
    horizonDays,
    verdictsStored,
    backtestRun: validationRunStatus(),
    provenStrategies: proven ? { INDEX: sorted(proven.INDEX), STOCK: sorted(proven.STOCK) } : null,
    provenByTraderType: (Object.entries(TRADER_TYPE_HORIZON) as Array<[TraderType, number]>).map(([type, days]) => ({
      traderType: type,
      horizonDays: days,
      INDEX: sorted(all.get(days)?.INDEX),
      STOCK: sorted(all.get(days)?.STOCK),
    })),
    symbols: out,
  };
}
