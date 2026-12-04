import { WebSocketServer, WebSocket } from "ws";
import { logger } from "../utils/logger.js";
import * as radarService from "../services/radar.service.js";
import * as strategyService from "../services/strategy.service.js";
import * as radarSelectionService from "../services/radarSelection.service.js";
import { canUseById } from "../services/subscription/subscription.service.js";
import type { RadarAlertDto, RadarSummaryDto } from "../models/radar.model.js";
import type { OpportunityResponseDto } from "../models/strategy.model.js";
import { startHeartbeat } from "./heartbeat.js";
import { createLiveAccessRegistry, type LiveClient } from "./liveAccessRegistry.js";
import { sendIfNotBackedUp } from "./backpressure.js";
import { setTradeAlertPusher } from "../services/tradeAlert.service.js";

/**
 * Built with `noServer: true` and routed manually from server.ts's single
 * `upgrade` listener - see marketData.gateway.ts for why. Like that gateway,
 * clients are authenticated on upgrade and only receive radar output while
 * their own Upstox connection is usable.
 */
export const WS_PATH = "/ws/radar";

/**
 * A client currently viewing one opportunity's detail page (OpportunityDetailPage)
 * tells us via a "watch-symbol" message - `null`/unset means nobody's watching
 * anything and this client only gets the generic radar-summary broadcast.
 *
 * Unlike the summary, this can't be one shared computation for everyone
 * watching the same symbol: risk level is a scoring input, not just a filter
 * applied afterward - it can change which strikes findOpportunity picks as
 * the best candidate, not merely the score number. So each watcher gets their
 * own personalized findOpportunity(symbol, theirUserId) call, same as the
 * REST endpoint they used to poll.
 */
interface RadarClient extends LiveClient {
  watchedSymbol?: string | null;
}

let wss: WebSocketServer | null = null;
let stopHeartbeat: (() => void) | null = null;
let unsubscribeSummary: (() => void) | null = null;
let unsubscribeAlerts: (() => void) | null = null;

/** Radar pushes are premium: none for a user without RADAR access (a no-op unless SUBSCRIPTIONS_ENFORCED). */
const radarAllowed = (userId: string | undefined) => (userId ? canUseById(userId, "RADAR").catch(() => true) : Promise.resolve(true));

async function sendSummary(socket: LiveClient, fresh = false): Promise<void> {
  try {
    if (!(await radarAllowed(socket.userId))) return;
    const shared = fresh ? await radarService.scanRadarNow() : await radarService.getRadarSummary();
    // Each viewer gets the list as THEIR account can act on it - see radarService.personalizeSummary.
    const summary = socket.userId ? await radarService.personalizeSummary(shared, socket.userId, { ownScan: true }) : shared;
    if (socket.readyState === WebSocket.OPEN && socket.entitled) {
      socket.send(JSON.stringify({ type: "radar-summary", data: summary }));
    }
  } catch (err) {
    logger.warn({ err }, "Failed to send radar summary to client");
  }
}

/**
 * `shared` dedupes within one refresh cycle: several tabs of the same user
 * on the same symbol get one computation, not one each.
 */
async function sendOpportunityDetail(socket: RadarClient, shared?: Map<string, Promise<OpportunityResponseDto>>): Promise<void> {
  const symbol = socket.watchedSymbol;
  if (!symbol || socket.readyState !== WebSocket.OPEN || !socket.entitled) {
    return;
  }

  try {
    if (!(await radarAllowed(socket.userId))) return;
    const key = `${socket.userId ?? ""}|${symbol}`;
    let pending = shared?.get(key);
    if (!pending) {
      pending = strategyService.findOpportunity(symbol, socket.userId);
      shared?.set(key, pending);
    }
    const detail = await pending;

    // The client may have switched (or stopped watching) while this was in
    // flight - never deliver a frame for a symbol they're no longer on.
    if (socket.watchedSymbol !== symbol || socket.readyState !== WebSocket.OPEN) {
      return;
    }

    sendIfNotBackedUp(socket, JSON.stringify({ type: "opportunity-detail", data: detail } satisfies { type: "opportunity-detail"; data: OpportunityResponseDto }));
  } catch (err) {
    logger.debug({ err, symbol }, "Failed to compute live opportunity detail for a watching client");
  }
}

// Sends the latest summary as soon as a client becomes entitled - on connect,
// and again if they connect their broker while this page is already open.
// Also re-sends whatever symbol they were already watching, for the same reason.
const registry = createLiveAccessRegistry({
  onGranted: (client) => {
    void sendSummary(client);
    void sendOpportunityDetail(client as RadarClient);
  },
});

export function attach(): WebSocketServer {
  wss = new WebSocketServer({ noServer: true });
  stopHeartbeat = startHeartbeat(wss);
  registry.start();

  wss.on("connection", (socket: RadarClient) => {
    logger.info("Frontend client connected to Options Radar feed");
    void registry.register(socket);

    socket.on("message", (data) => {
      try {
        const msg = JSON.parse(data.toString());

        if (msg.action === "refresh" && socket.entitled) {
          void sendSummary(socket, true);
        } else if (msg.action === "watch-symbol") {
          // A falsy/missing symbol means "stop watching" (e.g. the detail
          // page unmounted) - covers both explicit null and a malformed value.
          socket.watchedSymbol = typeof msg.symbol === "string" && msg.symbol.length > 0 ? msg.symbol : null;
          void sendOpportunityDetail(socket);
        }
      } catch (err) {
        logger.debug({ err }, "Invalid message from radar websocket client");
      }
    });

    socket.on("close", () => {
      logger.info("Frontend client disconnected from Options Radar feed");
    });

    socket.on("error", (error) => {
      logger.error({ error }, "Radar websocket client error");
    });
  });

  // Subscribe to internal radar service broadcasts
  unsubscribeSummary = radarService.onRadarSummary((summary: RadarSummaryDto) => {
    void broadcastSummaryPerUser(summary);

    // Same cadence as the summary (~every 3s while the market's open) - reuse
    // it as the "market moved, refresh" signal for anyone watching a symbol.
    const shared = new Map<string, Promise<OpportunityResponseDto>>();
    for (const client of registry.entitledClients()) {
      void sendOpportunityDetail(client as RadarClient, shared);
    }
  });

  unsubscribeAlerts = radarService.onRadarAlert((alert: RadarAlertDto) => {
    void broadcastAlertPerUser(alert);
  });

  // Locked-trade alerts are one user's own data: sent only to that user's
  // sessions (never a broadcast), and not gated on live-data entitlement -
  // an expired broker token must not hide a warning about their position.
  setTradeAlertPusher((userId, payload) => {
    const message = JSON.stringify(payload);
    let sessions = 0;
    for (const client of registry.clientsOfUser(userId)) {
      client.send(message);
      sessions++;
    }
    return sessions;
  });

  logger.info(`Options Radar websocket gateway attached at ${WS_PATH}`);
  return wss;
}

/**
 * One personalization per user per scan (several tabs share it), then a
 * backpressure-aware send to each of that user's clients.
 */
async function broadcastSummaryPerUser(summary: RadarSummaryDto): Promise<void> {
  if (!wss) return;
  const byUser = new Map<string, LiveClient[]>();
  for (const client of registry.entitledClients()) {
    const key = client.userId ?? "";
    byUser.set(key, [...(byUser.get(key) ?? []), client]);
  }
  await Promise.all(
    [...byUser.entries()].map(async ([userId, clients]) => {
      if (!(await radarAllowed(userId || undefined))) return;
      const personal = userId ? await radarService.personalizeSummary(summary, userId, { ownScan: true }) : summary;
      const message = JSON.stringify({ type: "radar-summary", data: personal });
      for (const client of clients) {
        if (client.readyState === WebSocket.OPEN) sendIfNotBackedUp(client, message);
      }
    })
  );
}

/**
 * A radar alert goes only to the users it's about: market-wide alerts to everyone, a stock's alert to those with that
 * stock on their Radar (radarSelection - ALL means every stock). One selection lookup per user, cached.
 */
export async function broadcastAlertPerUser(alert: RadarAlertDto): Promise<void> {
  if (!wss) return;
  const message = JSON.stringify({ type: "radar-alert", data: alert });
  const byUser = new Map<string, LiveClient[]>();
  for (const client of registry.entitledClients()) {
    const key = client.userId ?? "";
    byUser.set(key, [...(byUser.get(key) ?? []), client]);
  }
  await Promise.all(
    [...byUser.entries()].map(async ([userId, clients]) => {
      if (!(await radarAllowed(userId || undefined))) return;
      const symbols = userId ? await radarSelectionService.selectedSymbols(userId) : null;
      if (!radarSelectionService.alertConcerns(alert, symbols)) return;
      // An alert is a one-off event - always delivered, never skipped for backpressure.
      for (const client of clients) if (client.readyState === WebSocket.OPEN) client.send(message);
    })
  );
}

export function broadcast(payload: { type: "radar-summary" | "radar-alert"; data: unknown }): void {
  if (!wss || wss.clients.size === 0) {
    return;
  }

  const message = JSON.stringify(payload);

  // A summary is superseded by the next scan, so a backed-up client can skip
  // one; an alert is a one-off event and is always delivered.
  for (const client of registry.entitledClients()) {
    if (payload.type === "radar-alert") client.send(message);
    else sendIfNotBackedUp(client, message);
  }
}

export function close(): void {
  setTradeAlertPusher(null);
  registry.stop();
  stopHeartbeat?.();
  unsubscribeSummary?.();
  unsubscribeAlerts?.();
  wss?.close();
}
