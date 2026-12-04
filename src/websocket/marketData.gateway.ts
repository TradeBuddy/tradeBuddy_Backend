import { WebSocket, WebSocketServer } from "ws";
import { logger } from "../utils/logger.js";
import type { MarketTick } from "../models/market.model.js";
import * as marketService from "../services/market.service.js";
import { startHeartbeat } from "./heartbeat.js";
import { createLiveAccessRegistry, type LiveClient } from "./liveAccessRegistry.js";
import { sendIfNotBackedUp } from "./backpressure.js";

/**
 * Outbound websocket server that broadcasts live market ticks to connected
 * frontend clients. Separate from `integrations/upstox/upstox.websocket.ts`,
 * which is the inbound connection to Upstox's feed.
 *
 * Built with `noServer: true` and routed manually from server.ts's single
 * `upgrade` listener (ws's documented pattern for sharing one HTTP server
 * across multiple WebSocketServers) - two independent `{ server, path }`
 * instances on the same httpServer intermittently 400'd each other's
 * handshakes instead of just ignoring non-matching paths.
 *
 * Every client is authenticated during that upgrade, and ticks are only sent
 * to clients whose own Upstox connection is usable - see liveAccessRegistry.ts.
 *
 * Ticks are coalesced per instrument (latest wins) and flushed every
 * TICK_FLUSH_MS as one "market-ticks" frame, instead of one frame per tick
 * per client. A "feed-status" frame is pushed whenever the upstream feed
 * connects/drops and every FEED_STATUS_EVERY_MS, so a client can tell
 * "prices are quiet" from "prices stopped" and grey out held values.
 */
export const WS_PATH = "/ws/market-data";
export const TICK_FLUSH_MS = 250;
export const FEED_STATUS_EVERY_MS = 5_000;

let wss: WebSocketServer | null = null;
let stopHeartbeat: (() => void) | null = null;
let flushTimer: NodeJS.Timeout | null = null;
let feedStatusTimer: NodeJS.Timeout | null = null;
const pendingTicks = new Map<string, MarketTick>();

function feedStatusPayload(): string {
  return JSON.stringify({ type: "feed-status", data: marketService.getFeedHealthSnapshot() });
}

const registry = createLiveAccessRegistry({
  onGranted: (client) => {
    if (client.readyState === WebSocket.OPEN) client.send(feedStatusPayload());
  },
});

export function attach(): WebSocketServer {
  wss = new WebSocketServer({ noServer: true });
  stopHeartbeat = startHeartbeat(wss);
  registry.start();
  flushTimer = setInterval(flushTicks, TICK_FLUSH_MS);
  feedStatusTimer = setInterval(broadcastFeedStatus, FEED_STATUS_EVERY_MS);

  wss.on("connection", (socket: LiveClient) => {
    logger.info("Frontend client connected to market data feed");
    void registry.register(socket);

    socket.on("close", () => {
      logger.info("Frontend client disconnected from market data feed");
    });

    socket.on("error", (error) => {
      logger.error({ error }, "Market data websocket client error");
    });
  });

  logger.info(`Market data websocket gateway attached at ${WS_PATH}`);
  return wss;
}

/** Queues ticks for the next flush; a newer tick for the same instrument replaces the queued one. */
export function broadcastTicks(ticks: MarketTick[]): void {
  if (!wss) {
    return;
  }

  for (const tick of ticks) {
    pendingTicks.set(tick.instrumentKey, tick);
  }
}

export function flushTicks(): void {
  if (!wss || pendingTicks.size === 0) {
    return;
  }

  const payload = JSON.stringify({ type: "market-ticks", ticks: [...pendingTicks.values()] });
  pendingTicks.clear();

  for (const client of registry.entitledClients()) {
    sendIfNotBackedUp(client, payload);
  }
}

/** Status frames are small and state-changing, so they skip the backpressure drop. */
export function broadcastFeedStatus(): void {
  if (!wss) {
    return;
  }

  const payload = feedStatusPayload();
  for (const client of registry.entitledClients()) {
    client.send(payload);
  }
}

export function close(): void {
  registry.stop();
  stopHeartbeat?.();
  if (flushTimer) clearInterval(flushTimer);
  if (feedStatusTimer) clearInterval(feedStatusTimer);
  flushTimer = null;
  feedStatusTimer = null;
  pendingTicks.clear();
  wss?.close();
  // Ticks can still arrive while the process shuts down - with no flush
  // timer they'd queue forever, so a closed gateway accepts none.
  wss = null;
}
