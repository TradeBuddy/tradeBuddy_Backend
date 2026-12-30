import { createServer } from "node:http";
import { env } from "./config/env.js";
import { connectDatabase, disconnectDatabase } from "./config/database.js";
import { logger } from "./utils/logger.js";
import { startStallWatch } from "./utils/stallWatch.js";
import { createApp } from "./app.js";
import * as marketService from "./services/market.service.js";
import * as upstoxMarketFeed from "./integrations/upstox/upstox.websocket.js";
import * as marketDataGateway from "./websocket/marketData.gateway.js";
import * as radarGateway from "./websocket/radar.gateway.js";
import * as adminGateway from "./websocket/admin.gateway.js";
import { upgradeIdentity } from "./websocket/authenticateUpgrade.js";
import type { LiveClient } from "./websocket/liveAccessRegistry.js";
import * as radarService from "./services/radar.service.js";
import * as connectionService from "./services/connection.service.js";
import * as autoPilot from "./services/autoPilot.service.js";
import * as radarSignals from "./services/radarSignals.service.js";
import { startUpstoxAutoLogin, stopUpstoxAutoLogin } from "./services/upstoxAutoLogin.service.js";
import { startWhatsAppWeb, stopWhatsAppWeb } from "./integrations/whatsappWeb/whatsappWeb.client.js";
import { startEndOfDayReportScheduler, stopEndOfDayReportScheduler } from "./services/endOfDayReport.service.js";
import * as connectionRepository from "./repositories/connection.repository.js";
import * as centralAccounts from "./services/centralAccounts.service.js";
import * as upstoxClient from "./integrations/upstox/upstox.client.js";
import { applyBrokerCalendar, parseBrokerHolidays } from "./services/exchangeCalendar.js";
import { ensureInstrumentsFresh, onInstrumentsSynced } from "./services/instrumentSync.service.js";
import { resetUniverseCache } from "./services/radarSelection.service.js";
import { ensureRequiredHistory, runIncrementalSyncForTrackedCandles } from "./services/candleSync.service.js";
import { startFuturesWorkers } from "./modules/futures/workers/futures.workers.js";
import { loadAiSettings } from "./services/aiSettings.service.js";
import { startTodayStore } from "./services/todayGate.js";
import { startTodaySignals } from "./services/todaySignals.js";
import { startPlaybookPaper } from "./services/playbookPaper.js";
import { startRealCloseWorker } from "./modules/optionsRealBacktest/closeBuilder.js";
import type { MarketTick } from "./models/market.model.js";
import { syncEconomicCalendar } from "./services/economicCalendar.service.js";
import { archiveBacklogDone, runSnapshotArchive } from "./services/snapshotArchive.service.js";
import { runLogArchive } from "./services/logArchive.service.js";
import { runSubscriptionSweep } from "./services/subscription/subscription.service.js";
import { runOptionHistoryDaily } from "./services/optionHistory.service.js";
import { duringMarket, runBackfill, runDailyCapture } from "./services/marketDataStore/derivativeHistory.service.js";
import { runStorageGuard } from "./services/marketDataStore/storageGuard.service.js";
import { hasAnyVerdict, runNightlyStrategyValidation, startValidationInBackground } from "./services/strategyEvidence.service.js";
import { startDailyIstJob } from "./utils/dailySchedule.js";
import { liveOiStore } from "./services/oiState.service.js";
import { liveBarStore } from "./services/intradayBars.service.js";
import { ExpiryClock, TriggerDetector, TriggerDispatcher } from "./services/triggers.service.js";
import * as optionChainService from "./services/optionChain.service.js";
import { allUnderlyingSymbols, getKnownLevels, registerUnderlying, symbolForUnderlyingKey, underlyingForOption } from "./services/instrumentRegistry.js";
import * as instrumentRepository from "./repositories/instrument.repository.js";
import { isIndianMarketOpen } from "./utils/marketHours.js";
import { onWorldShock, startWorldNewsPolling, stopWorldNewsPolling } from "./services/worldNews.service.js";
import { onNews, setMatchers as setNewsMatchers, startNewsPolling, stopNewsPolling } from "./services/news.service.js";
import { startSchemaWatch, stopSchemaWatch, warnIfSchemaOutdated } from "./services/systemHealth.service.js";
import { startTradeMonitor, stopTradeMonitor } from "./services/trackedTrade.service.js";
import { startTickRecorder, stopTickRecorder } from "./services/tickRecorder.service.js";
import { evaluateBatchPendingSnapshots } from "./services/performanceAnalytics.service.js";

async function main(): Promise<void> {
  await connectDatabase();

  const app = createApp();
  const httpServer = createServer(app);

  let onFeedConnectedSync: (() => Promise<void>) | null = null;
  const marketDataWss = marketDataGateway.attach();
  const radarWss = radarGateway.attach();
  const adminWss = adminGateway.attach();

  // Both websocket servers are built with `noServer: true` and share this
  // one `upgrade` listener, dispatching by path - two independent
  // `{ server, path }` WebSocketServer instances on the same httpServer
  // intermittently 400'd each other's handshakes instead of just ignoring
  // requests for the other's path.
  httpServer.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "", `http://${request.headers.host}`);
    const { pathname } = url;

    const wssForPath =
      pathname === marketDataGateway.WS_PATH ? marketDataWss
      : pathname === radarGateway.WS_PATH ? radarWss
      : pathname === adminGateway.WS_PATH ? adminWss
      : null;

    if (!wssForPath) {
      socket.destroy();
      return;
    }

    // Live data is per user, so every client must identify itself up front -
    // the gateways then decide what that user is allowed to receive.
    const identity = upgradeIdentity(url);
    if (!identity) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    // Admin accounts only get the admin feed; the market and radar feeds are trader features.
    if (identity.role === "ADMIN" && wssForPath !== adminWss) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const userId = identity.userId;

    wssForPath.handleUpgrade(request, socket, head, (ws) => {
      (ws as LiveClient).userId = userId;
      wssForPath.emit("connection", ws, request);
    });
  });

  // Start Options Radar background scanner
  // Logs any event-loop stall (slow pages, socket drops) with the jobs that were running.
  const stopStallWatch = startStallWatch();
  const stopTodayStore = startTodayStore();
  startTodaySignals();
  await loadAiSettings();
  radarService.startRadarScanner(env.market.radarScanIntervalMs);

  // Daily 08:00/08:30/08:45/09:00 IST Upstox Access Token Request job (each sends the user an approval prompt in the
  // Upstox app) - only when UPSTOX_TOKEN_REQUESTS_ENABLED=true. Off by default: no morning approval prompts; users
  // renew through the Telegram auto-login or by reconnecting. See connection.service.ts's runScheduledTokenRequests.
  if (env.upstox.tokenRequestsEnabled) connectionService.startTokenRequestScheduler(60_000);
  else logger.info("Upstox morning token requests are off (UPSTOX_TOKEN_REQUESTS_ENABLED) - no daily approval prompts");

  // Morning Upstox login over Telegram (bot asks for the OTP) - a no-op unless
  // UPSTOX_AUTO_LOGIN_ENABLED=true. Runs before the 08:00 Access Token Request.
  startUpstoxAutoLogin();

  // WhatsApp Web session that sends sign-up codes - a no-op unless WHATSAPP_WEB_ENABLED=true. Starts in the
  // background (Chrome takes a few seconds); until it is ready, sign-up answers "try again in a few minutes".
  void startWhatsAppWeb();

  // Paper auto-pilot - a no-op unless AUTO_PILOT_ENABLED=true (and then only for
  // users who opted in). PAPER mode only: it never places a broker order.
  autoPilot.startAutoPilot();
  radarSignals.startRadarSignals();

  // Autonomous end-of-day report - a no-op unless EOD_REPORT_ENABLED=true.
  // Generates, persists and delivers each opted-in user's report after close,
  // server-side, whether or not anyone opens the app.
  startEndOfDayReportScheduler();

  // Ticks flow: Upstox feed -> in-memory current state -> broadcast to
  // frontend clients. Periodic snapshots are persisted separately below.
  // Feed state gates opportunity generation: while disconnected, the last
  // held ticks must never be presented as live (see marketRegime.service's
  // data-quality check).
  // The feed's stall watchdog only fires during the session.
  upstoxMarketFeed.setSessionClock(() => isIndianMarketOpen());
  // Clients are told immediately so held prices are greyed out, not shown as live.
  upstoxMarketFeed.upstoxFeedEmitter.on("connected", () => {
    marketService.setFeedConnected(true);
    marketDataGateway.broadcastFeedStatus();
    // A (re)connected broker can fill missing history right away instead of on the next 15-minute tick.
    void onFeedConnectedSync?.().catch((error) => logger.error({ error }, "Candle history check after feed connect failed"));
  });
  upstoxMarketFeed.upstoxFeedEmitter.on("disconnected", () => {
    marketService.setFeedConnected(false);
    marketDataGateway.broadcastFeedStatus();
  });

  // Rolling intraday bars for every underlying (index / equity), plus the
  // event triggers that revalidate one symbol immediately (audit §§13, 37).
  const triggerDetector = new TriggerDetector();
  const triggerDispatcher = new TriggerDispatcher(
    (symbol, trigger) => radarService.scanRadarNow(undefined, { symbols: [symbol], trigger }),
    2_000,
    () => isIndianMarketOpen()
  );
  const registerTracked = () =>
    instrumentRepository
      .findTrackedUnderlyings()
      .then((instruments) => {
        instruments.forEach((instrument) => registerUnderlying(instrument.instrumentKey, instrument.underlyingSymbol ?? instrument.symbol));
        setNewsMatchers(instruments.filter((instrument) => instrument.instrumentType === "EQUITY").map((instrument) => ({ symbol: instrument.underlyingSymbol ?? instrument.symbol, name: instrument.name })));
      })
      .catch((error) => logger.warn({ error }, "Failed to register tracked underlyings for triggers"));
  void registerTracked();
  const registryInterval = setInterval(() => void registerTracked(), 10 * 60_000);

  // Expiry day: revalidate everything expiring today once the clock passes 14:30 IST (§50).
  const expiryClock = new ExpiryClock();
  const expiryInterval = setInterval(() => {
    if (!isIndianMarketOpen()) return;
    void (async () => {
      const nearest = new Map<string, string>();
      for (const symbol of allUnderlyingSymbols()) {
        const expiries = await optionChainService.getExpiries(symbol).catch(() => [] as string[]);
        if (expiries[0]) nearest.set(symbol, expiries[0]);
      }
      for (const symbol of expiryClock.due(Date.now(), nearest)) triggerDispatcher.fire(symbol, ["EXPIRY_APPROACHING"]);
    })();
  }, 60_000);

  // News: a matched announcement revalidates that symbol immediately.
  onNews((item) => {
    for (const symbol of item.symbols) triggerDispatcher.fire(symbol, ["NEWS"]);
  });
  startNewsPolling();
  // World news: a new market-wide shock alerts everyone; the indices are re-read at once, stocks on the next scan.
  onWorldShock((shock) => {
    radarService.announceWorldShock(shock);
    for (const symbol of ["NIFTY", "BANKNIFTY", "SENSEX"]) triggerDispatcher.fire(symbol, ["NEWS"]);
  });
  startWorldNewsPolling();
  // Trades users actually took: target / stop / time stop / regime change, every 15s.
  startTradeMonitor();
  // Raw ticks to disk - the history a tick-level scalper rule is validated on before it's built (TICK_RECORDING).
  startTickRecorder();
  void warnIfSchemaOutdated();
  startSchemaWatch();

  marketService.onTick((tick) => {
    const t = tick.capturedAt.getTime();
    if (/_(INDEX|EQ)\|/.test(tick.instrumentKey)) {
      liveBarStore.record(tick.instrumentKey, tick.ltp, tick.volume, t);
      const symbol = symbolForUnderlyingKey(tick.instrumentKey);
      if (symbol) triggerDispatcher.fire(symbol, triggerDetector.underlyingTick(tick.instrumentKey, tick, liveBarStore.state(tick.instrumentKey, t), getKnownLevels(symbol)));
    } else {
      const underlying = underlyingForOption(tick.instrumentKey);
      if (underlying) triggerDispatcher.fire(underlying, triggerDetector.optionTick(tick.instrumentKey, tick, t, tick.oiAsOf?.getTime() === t));
    }
  });

  // OI state engine: every accepted derivative tick with a real OI reading.
  marketService.onTick((tick) => {
    if (tick.oi !== null && tick.oiAsOf && tick.oiAsOf.getTime() === tick.capturedAt.getTime() && /_FO\|/.test(tick.instrumentKey)) {
      liveOiStore.record(tick.instrumentKey, { t: tick.capturedAt.getTime(), oi: tick.oi, ltp: tick.ltp, volume: tick.volume });
    }
  });

  upstoxMarketFeed.upstoxFeedEmitter.on("tick", (tick: MarketTick) => {
    const mergedTicks = marketService.updateTicks([tick]);
    marketDataGateway.broadcastTicks(mergedTicks);
  });

  // Upstox tokens expire daily; when the shared feed discovers this (a 401
  // authorizing the websocket), flag whichever connection owns that dead
  // token as EXPIRED so the UI stops claiming "Connected" and prompts a
  // fresh OAuth login instead of silently returning zero opportunities.
  // Upstox rejected the feed's token: flag it, and fail over to the next central account (1 → 2 → 3).
  upstoxMarketFeed.upstoxFeedEmitter.on("auth-expired", (token: string) => {
    marketService.markLiveFeedStopped();
    connectionRepository.markExpiredByAccessToken(token).catch((error) => {
      logger.error({ error }, "Failed to mark expired broker connection after auth failure");
    });
    centralAccounts.reportFeedFailure(token, "auth").catch((error) => {
      logger.error({ error }, "Central account failover after a rejected token failed");
    });
  });
  // The feed keeps failing to connect on this token - try the next central account while it cools down.
  upstoxMarketFeed.upstoxFeedEmitter.on("unhealthy", (token: string) => {
    centralAccounts.reportFeedFailure(token, "unhealthy").catch((error) => {
      logger.error({ error }, "Central account failover after repeated feed failures failed");
    });
  });

  const snapshotInterval = setInterval(() => {
    void marketService.persistCurrentSnapshots();
  }, env.marketSnapshotPersistIntervalMs);

  // Subscriptions: expire ended periods, send reminders (each once), drop orders never paid. Any time of day.
  const subscriptionSweep = () => void runSubscriptionSweep().catch((error) => logger.warn({ error }, "Subscription sweep failed"));
  const subscriptionInterval = setInterval(subscriptionSweep, env.subscriptions.sweepIntervalMs);
  subscriptionSweep();

  // Daily at 16:00 IST (SNAPSHOT_ARCHIVE_DAILY_AT): snapshot days past the
  // Postgres retention window move to gzipped JSON files. A backlog bigger
  // than one run (maxDaysPerRun days) keeps going on the next minute's check.
  const stopSnapshotArchive = startDailyIstJob("snapshot-archive", env.snapshotArchive.dailyAt, async () => {
    if (isIndianMarketOpen()) return false;
    return archiveBacklogDone(await runSnapshotArchive(), env.snapshotArchive.maxDaysPerRun);
  });

  // Daily at 16:30 IST (LOG_ARCHIVE_DAILY_AT): RadarAlert / PredictionChangeLog rows past their retention window
  // move to gzipped JSON files. A backlog bigger than one run keeps going on the next minute's check.
  const stopLogArchive = startDailyIstJob("log-archive", env.logArchive.dailyAt, async () => {
    if (isIndianMarketOpen()) return false;
    const result = await runLogArchive();
    return result.done;
  });

  // Daily at 15:45 IST (OPTION_HISTORY_DAILY_AT), before the snapshot archive: one closing quote per near-the-money
  // option contract for the day (OptionDailyQuote), and days past its retention window moved to monthly JSON files.
  const stopOptionHistory = startDailyIstJob("option-history", env.optionHistory.dailyAt, async () => {
    if (isIndianMarketOpen()) return false;
    const { built, archived } = await runOptionHistoryDaily();
    logger.info({ days: built.map((day) => day.day), quotes: built.reduce((sum, day) => sum + day.quotes, 0), archivedRows: archived.rows }, "Option history updated");
    return true;
  });

  // Derivative minute history (marketDataStore): after the close, the day's 1-minute candles of every live futures
  // contract and the nearest index option expiries; in the evening, a paced resumable backfill of spot history and -
  // with Upstox Plus - every expired contract Upstox still serves; daily, the database size guard.
  const stopDerivativeCapture = env.derivativeHistory.enabled
    ? startDailyIstJob("derivative-capture", env.derivativeHistory.captureAt, async () => {
        if (isIndianMarketOpen()) return false;
        const summary = await runDailyCapture();
        return summary.complete || summary.notes.includes("No connected Upstox account");
      })
    : () => {};
  const stopDerivativeBackfill = env.derivativeHistory.enabled
    ? startDailyIstJob("derivative-backfill", env.derivativeHistory.backfillAt, async () => {
        if (duringMarket(new Date())) return true;
        const summary = await runBackfill();
        return summary.complete || summary.notes.includes("No connected Upstox account");
      })
    : () => {};
  // The same backfill from 00:05 until the 09:00 open (weekends: all day) - together with the 20:00 job, ~13 quiet hours.
  const stopDerivativeBackfillOvernight = env.derivativeHistory.enabled
    ? startDailyIstJob("derivative-backfill-overnight", "00:05", async () => {
        if (duringMarket(new Date())) return true;
        const summary = await runBackfill();
        return summary.complete || summary.notes.includes("No connected Upstox account");
      })
    : () => {};
  const stopStorageGuard = startDailyIstJob("storage-guard", env.storageGuard.dailyAt, async () => {
    if (isIndianMarketOpen()) return false;
    await runStorageGuard();
    return true;
  });

  // Nightly at 18:30 IST (STRATEGY_VALIDATION_DAILY_AT): walk-forward backtest of every strategy; the saved verdicts
  // decide which strategies auto-pilot may buy (only EDGE ones, while AUTO_PILOT_REQUIRE_PROVEN_EDGE is on).
  const stopStrategyValidation = startDailyIstJob("strategy-validation", env.strategyValidation.dailyAt, async () => {
    if (isIndianMarketOpen()) return false;
    const { saved, edge } = await runNightlyStrategyValidation();
    logger.info({ saved, edge }, "Strategy verdicts updated - auto-pilot buys only these EDGE strategies");
    return true;
  });
  // No verdicts stored (fresh deploy, empty table): auto-pilot would buy nothing until 18:30. Validate the indices now -
  // a handful of symbols, light enough during market hours; stocks follow in the nightly run.
  setTimeout(() => {
    void hasAnyVerdict()
      .then((any) => {
        if (!any && startValidationInBackground(["INDEX"])) logger.info("No strategy verdicts stored - validating indices now");
      })
      .catch((error) => logger.warn({ error }, "Startup strategy-verdict check failed"));
  }, 60_000).unref();

  // Instrument list (stocks, indices, F&O contracts) from Upstox's public master file - no login needed. Synced at
  // startup when it's empty or stale, then checked hourly; each sync feeds new instruments to the live feed and
  // the radar's stock list without a restart.
  const stopSyncListener = onInstrumentsSynced(async () => {
    resetUniverseCache();
    const subscribed = await marketService.subscribeTrackedInstruments();
    void registerTracked();
    logger.info({ subscribed }, "Instruments synced - live feed and radar stock list refreshed");
  });
  const checkInstruments = () =>
    ensureInstrumentsFresh(env.instrumentSyncIntervalMs).catch((error) => {
      logger.error({ error }, "Instrument sync failed");
    });
  void checkInstruments();
  const instrumentSyncInterval = setInterval(() => void checkInstruments(), 60 * 60_000);

  // Every tick: tracked underlyings with NO history for an interval the
  // radar reads get a bounded backfill (~400 days daily, 10 days hourly) -
  // otherwise a fresh deployment answers INSUFFICIENT_HISTORY for every
  // symbol until someone runs `npm run sync:candles`. Everything that
  // already has candles is then kept current incrementally.
  const syncCandles = async () => {
    const connection = await connectionRepository.findAnyConnected();
    if (!connection) {
      return;
    }
    await ensureRequiredHistory(connection.accessToken);
    await runIncrementalSyncForTrackedCandles(connection.accessToken);
  };
  onFeedConnectedSync = syncCandles;
  void syncCandles().catch((error) => logger.error({ error }, "Initial candle history check failed"));
  const candleSyncInterval = setInterval(() => {
    syncCandles().catch((error) => {
      logger.error({ error }, "Periodic candle sync failed");
    });
  }, env.candle.syncIntervalMs);

  // Paper trading: every persisted WATCH/READY prediction is settled against
  // real daily candles once it has expired, so the radar's live record builds
  // up on its own. A snapshot whose settlement-day candle isn't synced yet
  // stays PENDING and is retried on the next pass.
  const settleOutcomes = () =>
    evaluateBatchPendingSnapshots(50)
      .then(({ evaluated }) => evaluated > 0 && logger.info({ evaluated }, "Settled expired predictions (paper outcomes)"))
      .catch((error) => logger.warn({ error }, "Paper outcome settlement failed"));
  const outcomeInterval = setInterval(() => void settleOutcomes(), 30 * 60_000);

  // Exchange price bands (circuit limits) aren't on the stream - refresh them
  // from the REST quote so circuit-locked names are blocked (Part 57).
  const refreshCircuits = async () => {
    const connection = await connectionRepository.findAnyConnected();
    if (!connection) return;
    await marketService.refreshCircuitLimits(connection.accessToken);
  };
  void refreshCircuits().catch((error) => logger.warn({ error }, "Initial circuit-limit refresh failed"));

  // Exchange holidays and special sessions from the broker, so "is the market open" and expiry checks follow the
  // exchange's own calendar. Configured NSE_HOLIDAYS / NSE_SPECIAL_SESSIONS stay in force alongside it.
  const refreshExchangeCalendar = async () => {
    const connection = await connectionRepository.findAnyConnected();
    if (!connection) return;
    const calendar = parseBrokerHolidays(await upstoxClient.getMarketHolidays(connection.accessToken));
    applyBrokerCalendar(calendar);
    logger.info({ holidays: calendar.holidays.length, specialSessions: calendar.special.size }, "Exchange calendar loaded from the broker");
  };
  void refreshExchangeCalendar().catch((error) => logger.warn({ error }, "Exchange calendar refresh failed - using configured holidays only"));
  const exchangeCalendarInterval = setInterval(() => {
    refreshExchangeCalendar().catch((error) => logger.warn({ error }, "Exchange calendar refresh failed"));
  }, 12 * 60 * 60_000);
  const circuitInterval = setInterval(() => {
    refreshCircuits().catch((error) => logger.warn({ error }, "Circuit-limit refresh failed"));
  }, env.market.circuitRefreshMs);

  const syncCalendar = () => syncEconomicCalendar().catch((error) => {
    logger.error({ error }, "Economic calendar sync failed");
  });
  void syncCalendar();
  const economicCalendarInterval = setInterval(() => void syncCalendar(), env.economicCalendar.syncIntervalMs);

  // Futures module workers - independent schedule; every cycle is a no-op while the FUTURES_* flags are off.
  const stopFuturesWorkers = startFuturesWorkers();
  // Additive: closing option quotes for the real-price options backtest (own table; OptionDailyQuote untouched).
  const stopRealCloseWorker = startRealCloseWorker();
  // Follows the tested option setups on live bid / ask (paper, no orders): the record that decides "ready for real money".
  const stopPlaybookPaper = startPlaybookPaper();

  // Resume the shared live feed on restart on the best central account
  // (1 → 2 → 3), and keep re-checking it once a minute for failover/recovery.
  centralAccounts.startFailoverWatchdog();

  httpServer.listen(env.port, () => {
    logger.info(`TradeBuddy backend listening on port ${env.port}`);
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info(`Received ${signal}, shutting down gracefully`);

    centralAccounts.stopFailoverWatchdog();
    clearInterval(snapshotInterval);
    clearInterval(subscriptionInterval);
    stopSnapshotArchive();
    stopLogArchive();
    stopOptionHistory();
    stopDerivativeCapture();
    stopDerivativeBackfill();
    stopDerivativeBackfillOvernight();
    stopStorageGuard();
    stopStrategyValidation();
    clearInterval(instrumentSyncInterval);
    stopSyncListener();
    clearInterval(candleSyncInterval);
    clearInterval(economicCalendarInterval);
    stopFuturesWorkers();
    stopRealCloseWorker();
    stopPlaybookPaper();
    clearInterval(circuitInterval);
    clearInterval(exchangeCalendarInterval);
    clearInterval(registryInterval);
    clearInterval(expiryInterval);
    clearInterval(outcomeInterval);
    triggerDispatcher.stop();
    stopNewsPolling();
    stopWorldNewsPolling();
    stopTradeMonitor();
    await stopTickRecorder();
    stopSchemaWatch();
    radarService.stopRadarScanner();
    stopTodayStore();
    stopStallWatch();
    connectionService.stopTokenRequestScheduler();
    await stopUpstoxAutoLogin();
    // Closes its Chrome so no orphan browser holds the session folder; the login stays saved.
    await stopWhatsAppWeb();
    autoPilot.stopAutoPilot();
    radarSignals.stopRadarSignals();
    stopEndOfDayReportScheduler();
    upstoxMarketFeed.close();
    marketDataGateway.close();
    radarGateway.close();
    adminGateway.close();
    httpServer.close();

    await disconnectDatabase();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error) => {
  logger.error({ error }, "Failed to start TradeBuddy backend");
  process.exit(1);
});
