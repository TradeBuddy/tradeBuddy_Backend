import { EventEmitter } from "node:events";
import * as connectionRepository from "../repositories/connection.repository.js";

/**
 * Live market data is only shown to users whose OWN Upstox connection is
 * currently usable - one user connecting must not unlock data for everyone
 * else. The upstream feed is still a single shared connection (see
 * market.service.ts), so this is the gate in front of it, applied to both
 * the REST routes (requireLiveAccess middleware) and the websocket gateways
 * (websocket/liveAccessRegistry.ts).
 */
export async function hasLiveAccess(userId: string, now: Date = new Date()): Promise<boolean> {
  const connection = await connectionRepository.findActiveByUserId(userId);

  if (!connection || connection.status !== "CONNECTED") {
    return false;
  }

  // Upstox tokens expire daily; the stored status can lag behind that (it's
  // only flipped once the shared feed happens to notice), so the expiry
  // timestamp is checked too rather than trusting a stale "CONNECTED".
  return !(connection.tokenExpiresAt && connection.tokenExpiresAt <= now);
}

const liveAccessEvents = new EventEmitter();
const CHANGED_EVENT = "changed";

/** Call whenever a user's connection state changes (connect, disconnect, new token) so open websockets react immediately instead of waiting for the periodic re-check. */
export function notifyLiveAccessChanged(userId: string): void {
  liveAccessEvents.emit(CHANGED_EVENT, userId);
}

export function onLiveAccessChanged(listener: (userId: string) => void): () => void {
  liveAccessEvents.on(CHANGED_EVENT, listener);
  return () => liveAccessEvents.off(CHANGED_EVENT, listener);
}
