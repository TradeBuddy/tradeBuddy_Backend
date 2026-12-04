import { logger } from "../../../utils/logger.js";
import { getActive } from "../../../services/engineConfig.service.js";
import { MARKET_DATA_CONFIG_KEY, type MarketDataConfig } from "../configurations/marketData.config.js";
import { pollOnce } from "../services/futuresMarketData.service.js";
import { radarIntervalSeconds, runRadarOnce } from "../services/futuresRadar.service.js";
import { evaluateSignals } from "../services/futuresSignal.service.js";
import { monitorPaper } from "../services/futuresPaper.service.js";
import { startEvidenceWorker } from "../services/futuresEvidence.service.js";
import { runFuturesAutoPilot } from "../autoPilot/futuresAutoPilot.service.js";

/**
 * The Futures module's background work, on its own schedule (spec §4 "independent worker schedules").
 * Every cycle checks its feature flag first, so with Futures off a cycle is a no-op that never touches the database
 * or Upstox. Returns a stop function for graceful shutdown.
 */
export function startFuturesWorkers(): () => void {
  let timer: NodeJS.Timeout | null = null;
  let radarTimer: NodeJS.Timeout | null = null;
  let stopped = false;

  // Radar: its own cadence (default 60 s); a no-op while FUTURES_RADAR_ENABLED is off.
  const radarLoop = async () => {
    try {
      await runRadarOnce();
    } catch (error) {
      logger.error({ error }, "Futures radar cycle failed");
    }
    if (stopped) return;
    radarTimer = setTimeout(() => void radarLoop(), (await radarIntervalSeconds()) * 1000);
  };
  radarTimer = setTimeout(() => void radarLoop(), 20_000);

  // Prediction outcomes: every 5 minutes; a no-op while FUTURES_PREDICTION_ENABLED is off.
  const outcomeTimer = setInterval(() => {
    void evaluateSignals().catch((error) => logger.error({ error }, "Futures signal evaluation failed"));
  }, 5 * 60_000);

  const marketDataLoop = async () => {
    try {
      await pollOnce();
      // Paper stops/targets/limits are checked right after each quote refresh (no-op while paper trading is off).
      await monitorPaper();
      // Paper auto-pilot (opted-in users only, paper account only): enters live signals, time-exits at the deadline.
      await runFuturesAutoPilot().catch((error) => logger.error({ error }, "Futures paper auto-pilot cycle failed"));
    } catch (error) {
      logger.error({ error }, "Futures market data cycle failed");
    }
    if (stopped) return;
    let seconds = 15;
    try {
      seconds = (await getActive<MarketDataConfig>(MARKET_DATA_CONFIG_KEY)).payload.pollIntervalSeconds;
    } catch {
      // keep the default
    }
    timer = setTimeout(() => void marketDataLoop(), seconds * 1000);
  };

  timer = setTimeout(() => void marketDataLoop(), 5_000);
  // Backtest evidence for the radar gate: rerun daily after the close (no-op unless radar, backtests and the gate are on).
  const stopEvidence = startEvidenceWorker();
  return () => {
    stopEvidence();
    stopped = true;
    if (timer) clearTimeout(timer);
    if (radarTimer) clearTimeout(radarTimer);
    clearInterval(outcomeTimer);
  };
}
