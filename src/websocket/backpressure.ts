import type { WebSocket } from "ws";
import { logger } from "../utils/logger.js";

/**
 * A client whose socket can't keep up (slow mobile link, backgrounded tab)
 * would otherwise queue every frame in server memory without bound. Above
 * this many unsent bytes, superseded data frames are dropped for that
 * client - the next frame carries fresher values anyway.
 */
export const MAX_BUFFERED_BYTES = 1024 * 1024;

let droppedFrames = 0;

/** Sends `payload` unless the client is already backed up; returns whether it was sent. */
export function sendIfNotBackedUp(client: WebSocket, payload: string): boolean {
  if (client.bufferedAmount > MAX_BUFFERED_BYTES) {
    droppedFrames++;
    if (droppedFrames % 100 === 1) {
      logger.warn({ bufferedAmount: client.bufferedAmount, droppedFrames }, "Dropping frames for a backed-up websocket client");
    }
    return false;
  }

  client.send(payload);
  return true;
}

export function getDroppedFrameCount(): number {
  return droppedFrames;
}
