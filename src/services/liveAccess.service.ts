import { EventEmitter } from "node:events";
import * as connectionRepository from "../repositories/connection.repository.js";

/**
 * Live market data comes from ONE central Upstox account: an admin connects
 * it (Admin console → Central Upstox account), and while that connection is
 * usable every user gets live data. Users have no Upstox setup of their own -
 * when the central account is offline, everyone is told to contact the admin.
 *
 * This is the single gate in front of the shared feed, applied to both the
 * REST routes (requireLiveAccess middleware) and the websocket gateways
 * (websocket/liveAccessRegistry.ts).
 */

export type LiveDataSource = "CENTRAL" | null;

export interface LiveDataStatus {
  /** Whether this user gets live market data right now. */
  live: boolean;
  /** CENTRAL while the central account grants it, null while live data is off. */
  source: LiveDataSource;
  central: CentralStatus;
}

export interface CentralStatus {
  connected: boolean;
  /** No central account works, but one is on file with an expired/rejected token - the admin must reconnect. */
  expired: boolean;
  /** Which central account (1-3) is supplying live data, null while none works. */
  slot: number | null;
  connectedAt: string | null;
  tokenExpiresAt: string | null;
}

// Every REST call and every socket re-check asks for the central account;
// it changes rarely and every change goes through notifyLiveAccessChanged
// (which drops this), so a short cache spares the DB.
const CENTRAL_CACHE_MS = 5_000;
let centralCache: { at: number; value: Promise<CentralStatus> } | null = null;

async function readCentralStatus(now: Date): Promise<CentralStatus> {
  const connection = await connectionRepository.findCentralConnection(now);
  if (connection) {
    return {
      connected: true,
      expired: false,
      slot: connection.slot,
      connectedAt: connection.connectedAt.toISOString(),
      tokenExpiresAt: connection.tokenExpiresAt ? connection.tokenExpiresAt.toISOString() : null,
    };
  }
  const latest = await connectionRepository.findLatestCentralAccount();
  const expired = Boolean(latest && (latest.status === "EXPIRED" || (latest.status === "CONNECTED" && latest.tokenExpiresAt && latest.tokenExpiresAt <= now)));
  return { connected: false, expired, slot: null, connectedAt: null, tokenExpiresAt: null };
}

export async function getCentralStatus(now?: Date): Promise<CentralStatus> {
  // An explicit clock (tests) always reads fresh.
  if (now) return readCentralStatus(now);
  const nowMs = Date.now();
  if (!centralCache || nowMs - centralCache.at > CENTRAL_CACHE_MS) {
    const value = Promise.resolve().then(() => readCentralStatus(new Date(nowMs)));
    centralCache = { at: nowMs, value };
    // A failed lookup must not be served from the cache.
    value.catch(() => {
      if (centralCache?.value === value) centralCache = null;
    });
  }
  return centralCache.value;
}

/** The same for every user - it only depends on the central accounts. userId is kept for the callers' signature. */
export async function getLiveDataStatus(_userId?: string, now?: Date): Promise<LiveDataStatus> {
  const central = await getCentralStatus(now);
  return { live: central.connected, source: central.connected ? "CENTRAL" : null, central };
}

export async function hasLiveAccess(userId?: string, now?: Date): Promise<boolean> {
  return (await getLiveDataStatus(userId, now)).live;
}

const liveAccessEvents = new EventEmitter();
const CHANGED_EVENT = "changed";

/**
 * Call whenever a connection changes (connect, disconnect, new token) so open
 * websockets react immediately instead of waiting for the periodic re-check.
 * No userId = re-check everyone (the central account changed).
 */
export function notifyLiveAccessChanged(userId?: string): void {
  centralCache = null;
  liveAccessEvents.emit(CHANGED_EVENT, userId);
}

export function onLiveAccessChanged(listener: (userId: string | undefined) => void): () => void {
  liveAccessEvents.on(CHANGED_EVENT, listener);
  return () => liveAccessEvents.off(CHANGED_EVENT, listener);
}
