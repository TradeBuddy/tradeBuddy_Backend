import { WebSocket } from "ws";
import { logger } from "../utils/logger.js";
import { hasLiveAccess, onLiveAccessChanged } from "../services/liveAccess.service.js";

/** A websocket client that server.ts's upgrade handler has already authenticated (`userId` is set before the "connection" event fires). */
export interface LiveClient extends WebSocket {
  userId?: string;
  /** Whether this user's own Upstox connection is currently usable - live data is only ever sent to clients where this is true. */
  entitled?: boolean;
}

// Catches changes nothing notifies about directly - a token expiring on its
// own, or the shared feed discovering a dead token and flagging the row.
const RECHECK_INTERVAL_MS = 30_000;

interface RegistryOptions {
  /** Fired when a client becomes entitled - on connect, and again if they (re)connect their broker later. */
  onGranted?: (client: LiveClient) => void;
}

/**
 * Tracks every client of one gateway together with whether that client's
 * user may currently see live data, and tells the client when that changes
 * (`{type: "live-access", entitled}`) so the UI can swap between data and a
 * "connect your account" prompt without a reload.
 */
export function createLiveAccessRegistry(options: RegistryOptions = {}) {
  const clients = new Set<LiveClient>();
  let recheckTimer: NodeJS.Timeout | null = null;
  let unsubscribe: (() => void) | null = null;

  function setEntitled(client: LiveClient, entitled: boolean): void {
    if (client.entitled === entitled) {
      return;
    }

    client.entitled = entitled;

    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify({ type: "live-access", entitled }));
    }

    if (entitled) {
      options.onGranted?.(client);
    }
  }

  async function recheck(onlyUserId?: string): Promise<void> {
    const verdictByUser = new Map<string, boolean>();

    for (const client of clients) {
      const { userId } = client;
      if (!userId || (onlyUserId && userId !== onlyUserId)) {
        continue;
      }

      if (!verdictByUser.has(userId)) {
        try {
          verdictByUser.set(userId, await hasLiveAccess(userId));
        } catch (error) {
          // A DB hiccup shouldn't flip anyone's access either way - keep what they had.
          logger.warn({ error, userId }, "Live-access re-check failed, keeping previous state");
          verdictByUser.set(userId, client.entitled === true);
        }
      }

      setEntitled(client, verdictByUser.get(userId) as boolean);
    }
  }

  return {
    async register(client: LiveClient): Promise<void> {
      clients.add(client);
      client.on("close", () => clients.delete(client));

      let entitled = false;
      try {
        entitled = client.userId ? await hasLiveAccess(client.userId) : false;
      } catch (error) {
        logger.warn({ error, userId: client.userId }, "Live-access check failed on connect, treating as not entitled");
      }

      setEntitled(client, entitled);
    },

    /** Only clients whose own connection is usable - the only ones live data may be sent to. */
    *entitledClients(): Iterable<LiveClient> {
      for (const client of clients) {
        if (client.entitled && client.readyState === WebSocket.OPEN) {
          yield client;
        }
      }
    },

    /** Every open session of one authenticated user, entitled or not - for that user's own notifications. */
    *clientsOfUser(userId: string): Iterable<LiveClient> {
      for (const client of clients) {
        if (client.userId === userId && client.readyState === WebSocket.OPEN) {
          yield client;
        }
      }
    },

    start(): void {
      unsubscribe = onLiveAccessChanged((userId) => void recheck(userId));
      recheckTimer = setInterval(() => void recheck(), RECHECK_INTERVAL_MS);
    },

    stop(): void {
      unsubscribe?.();
      unsubscribe = null;
      if (recheckTimer) {
        clearInterval(recheckTimer);
        recheckTimer = null;
      }
    },
  };
}
