import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import protobuf from "protobufjs";
import WebSocket from "ws";
import { logger } from "../../utils/logger.js";
import { UnauthorizedError } from "../../utils/errors.js";
import { mapProtoFeedResponseToTicks } from "./upstox.mapper.js";
import type { UpstoxProtoFeedResponse } from "./upstox.types.js";
import * as upstoxService from "./upstox.service.js";

/** Reconnect backoff: 5s, 10s, 20s ... capped at 60s; reset once frames flow again. */
const RECONNECT_BASE_MS = 5000;
const RECONNECT_MAX_MS = 60_000;
/** Failed reconnects in a row on one token before the "unhealthy" event (≈35s at the backoff above). */
export const FAILOVER_AFTER_ATTEMPTS = 3;
/**
 * A socket that stays "open" but stops delivering frames is dead (half-open
 * connection, or the feed silently stopped after a server-side problem).
 * During the session Upstox streams continuously, so this much silence
 * triggers a forced re-authorize + reconnect instead of waiting forever for
 * a "close" that never comes.
 */
const STALL_AFTER_MS = 30_000;
const WATCHDOG_EVERY_MS = 10_000;
const SUBSCRIBE_DELAY_MS = 1000;
const PROTO_PATH = fileURLToPath(new URL("./MarketDataFeedV3.proto", import.meta.url));
const FEED_RESPONSE_TYPE_NAME = "com.upstox.marketdatafeederv3udapi.rpc.proto.FeedResponse";

/**
 * Emits normalized `MarketTick`s ("tick") and connection state changes
 * ("connected" / "disconnected") from the Upstox market-data-feed websocket.
 */
export const upstoxFeedEmitter = new EventEmitter();

let socket: WebSocket | null = null;
const subscribedKeys = new Set<string>();
let reconnectTimer: NodeJS.Timeout | null = null;
let accessToken: string | null = null;
let manuallyClosed = false;
let feedResponseType: protobuf.Type | null = null;
let reconnectAttempt = 0;
let lastMessageAt = 0;
let watchdogTimer: NodeJS.Timeout | null = null;
/** Injected by the app: stall detection only applies while the market is actually open. */
let isSessionOpen: () => boolean = () => true;

export function setSessionClock(fn: () => boolean): void {
  isSessionOpen = fn;
}

/**
 * The V3 feed streams protobuf-encoded binary frames (MarketDataFeedV3.proto,
 * copied verbatim from Upstox's official upstox-nodejs repo). Loaded once
 * and cached; `connect()` awaits this before opening the socket.
 */
async function ensureProtoLoaded(): Promise<protobuf.Type> {
  if (feedResponseType) {
    return feedResponseType;
  }

  const root = await protobuf.load(PROTO_PATH);
  feedResponseType = root.lookupType(FEED_RESPONSE_TYPE_NAME);
  return feedResponseType;
}

function decodeFeedMessage(raw: WebSocket.RawData): UpstoxProtoFeedResponse {
  if (!feedResponseType) {
    throw new Error("Protobuf schema not loaded yet");
  }

  const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
  const decoded = feedResponseType.decode(buffer);

  return feedResponseType.toObject(decoded, {
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  }) as UpstoxProtoFeedResponse;
}

function sendSubscription(instrumentKeys: string[], method: "sub" | "unsub"): void {
  if (!socket || socket.readyState !== WebSocket.OPEN || instrumentKeys.length === 0) {
    return;
  }

  // Sent as a binary frame (Buffer), not text - Upstox's feed server
  // silently drops subscribe/unsubscribe control messages sent as text.
  for (const [mode, keys] of Object.entries(groupByFeedMode(instrumentKeys))) {
    if (keys.length === 0) continue;
    socket.send(
      Buffer.from(
        JSON.stringify({
          guid: `tradebuddy-${Date.now()}-${mode}`,
          method,
          data: { mode, instrumentKeys: keys },
        })
      )
    );
  }
}

export type FeedMode = "full" | "option_greeks";

/**
 * The feed mode per instrument. Derivatives (NSE_FO / BSE_FO - the option chain legs, nearly all subscriptions) use
 * option_greeks: last price, best bid/ask with quantities, volume, OI, IV and greeks - everything a leg is priced,
 * gated and monitored on. Full mode adds 5-level depth and OHLC bars that only the underlyings (indices, stocks) use,
 * at ~2.6x the bytes per tick (3 Nov 2026: 1,800 full-mode keys and every tick, NIFTY's too, reached the app 3-16 s
 * after Upstox stamped it - all 55 underlyings STALE at once, safe mode SAFE, nothing could be bought). Pure.
 */
export function feedModeFor(instrumentKey: string): FeedMode {
  return /^[A-Z]+_FO\|/.test(instrumentKey) ? "option_greeks" : "full";
}

export function groupByFeedMode(instrumentKeys: string[]): Record<FeedMode, string[]> {
  const groups: Record<FeedMode, string[]> = { full: [], option_greeks: [] };
  for (const key of instrumentKeys) groups[feedModeFor(key)].push(key);
  return groups;
}

function scheduleReconnect(): void {
  if (reconnectTimer || manuallyClosed || !accessToken) {
    return;
  }

  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** reconnectAttempt);
  reconnectAttempt++;
  // Still failing after a few tries on this token: let the app fail over to
  // the next central account (centralAccounts.service.ts) - once per streak.
  if (reconnectAttempt === FAILOVER_AFTER_ATTEMPTS) {
    upstoxFeedEmitter.emit("unhealthy", accessToken);
  }
  logger.warn({ delayMs: delay, attempt: reconnectAttempt }, "Upstox market feed reconnect scheduled");
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect(accessToken as string);
  }, delay);
}

/** Forces a fresh authorize + socket when an "open" connection has gone silent. */
function startWatchdog(): void {
  if (watchdogTimer) return;
  watchdogTimer = setInterval(() => {
    if (manuallyClosed || !accessToken || !socket || socket.readyState !== WebSocket.OPEN || !isSessionOpen()) return;
    const silentFor = Date.now() - lastMessageAt;
    if (silentFor < STALL_AFTER_MS) return;
    logger.error({ silentForMs: silentFor, subscriptions: subscribedKeys.size }, "Upstox market feed stalled (open but silent) - forcing reconnect");
    upstoxFeedEmitter.emit("stalled", silentFor);
    upstoxFeedEmitter.emit("disconnected");
    socket.removeAllListeners();
    socket.terminate();
    socket = null;
    scheduleReconnect();
  }, WATCHDOG_EVERY_MS);
}

export function getFeedDiagnostics(): { open: boolean; lastMessageAgoMs: number | null; subscriptions: number; reconnectAttempt: number; compression: string | null; modes: Record<FeedMode, number> } {
  const modes = groupByFeedMode([...subscribedKeys]);
  return {
    compression: socket?.extensions ? String(socket.extensions) || null : null,
    modes: { full: modes.full.length, option_greeks: modes.option_greeks.length },
    open: socket?.readyState === WebSocket.OPEN,
    lastMessageAgoMs: lastMessageAt ? Date.now() - lastMessageAt : null,
    subscriptions: subscribedKeys.size,
    reconnectAttempt,
  };
}

function openSocket(feedUrl: string): void {
  // followRedirects: Upstox's feed URL issues a redirect during the
  // websocket handshake that must be followed (see upstox/upstox-nodejs#79).
  // No permessage-deflate (ws enables it on clients by default): every ~150-400 byte protobuf frame would be inflated
  // asynchronously on libuv's small shared thread pool - ws's own docs warn this slows high message rates - for
  // almost no saving on binary frames this small. Ticks must be processed the moment they arrive.
  socket = new WebSocket(feedUrl, { followRedirects: true, perMessageDeflate: false });

  socket.on("open", () => {
    logger.info({ subscriptions: subscribedKeys.size }, "Upstox market feed connected");
    // The stall clock starts at open - a connection that never delivers a frame is also dead.
    lastMessageAt = Date.now();
    startWatchdog();
    upstoxFeedEmitter.emit("connected");

    // Upstox's own example waits briefly after open before subscribing;
    // sending immediately silently drops the subscription.
    setTimeout(() => {
      if (subscribedKeys.size > 0) {
        sendSubscription([...subscribedKeys], "sub");
      }
    }, SUBSCRIBE_DELAY_MS);
  });

  socket.on("message", (raw: WebSocket.RawData) => {
    lastMessageAt = Date.now();
    reconnectAttempt = 0;

    try {
      const feedResponse = decodeFeedMessage(raw);
      const ticks = mapProtoFeedResponseToTicks(feedResponse);

      for (const tick of ticks) {
        upstoxFeedEmitter.emit("tick", tick);
      }
    } catch (error) {
      logger.error({ error }, "Failed to decode Upstox feed message");
    }
  });

  socket.on("error", (error) => {
    logger.error({ error }, "Upstox market feed error");
  });

  socket.on("close", (code: number, reason: Buffer) => {
    logger.warn({ code, reason: reason?.toString() || undefined, subscriptions: subscribedKeys.size }, "Upstox market feed disconnected");
    upstoxFeedEmitter.emit("disconnected");

    if (!manuallyClosed) {
      scheduleReconnect();
    }
  });
}

export async function connect(token: string): Promise<void> {
  // A different token (failover to another account) starts its own failure streak.
  if (token !== accessToken) reconnectAttempt = 0;
  accessToken = token;
  manuallyClosed = false;

  // connect() can be called again with a fresh token while a previous
  // (e.g. stale/expired-token) attempt is still mid-reconnect-backoff or
  // holding an open socket - clear both so we don't end up with two live
  // sockets or a pending retry that fires later.
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  // Strip listeners first so the old socket's "close" handler doesn't
  // schedule a redundant reconnect once we call close() on it below.
  socket?.removeAllListeners();
  socket?.close();

  try {
    await ensureProtoLoaded();
    const feedUrl = await upstoxService.authorizeMarketFeed(token);
    openSocket(feedUrl);
  } catch (error) {
    logger.error({ error }, "Failed to authorize Upstox market feed");

    if (error instanceof UnauthorizedError) {
      // This exact token will never succeed - retrying it every 5s forever
      // just hammers Upstox's auth endpoint. Stop, and let the app-level
      // listener (market.service.ts) flag the connection as needing a fresh
      // OAuth login instead.
      upstoxFeedEmitter.emit("auth-expired", token);
      return;
    }

    scheduleReconnect();
  }
}

export function subscribe(instrumentKeys: string[]): void {
  for (const key of instrumentKeys) {
    subscribedKeys.add(key);
  }

  sendSubscription(instrumentKeys, "sub");
}

export function unsubscribe(instrumentKeys: string[]): void {
  for (const key of instrumentKeys) {
    subscribedKeys.delete(key);
  }

  sendSubscription(instrumentKeys, "unsub");
}

export function close(): void {
  manuallyClosed = true;
  if (watchdogTimer) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
  }

  socket?.close();
}
