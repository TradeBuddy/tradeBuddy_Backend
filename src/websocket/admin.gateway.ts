import { WebSocketServer, WebSocket } from "ws";
import { logger } from "../utils/logger.js";
import { startHeartbeat } from "./heartbeat.js";
import type { LiveClient } from "./liveAccessRegistry.js";
import * as userRepository from "../repositories/user.repository.js";
import type { IncomingMessage } from "http";
import { getLiveUsersOverview } from "../services/adminUsers.service.js";
import { parseSince } from "../controllers/admin.controller.js";

/**
 * Admin live user-management panel ("CCTV") feed. Built with `noServer: true` and routed
 * from server.ts's single upgrade listener, like the other gateways. Only ADMIN users are
 * admitted (re-checked here, not just on upgrade). While any admin is watching, it pushes
 * the whole-board overview every PUSH_INTERVAL_MS. Read-only: the admin observes, never trades.
 */
export const WS_PATH = "/ws/admin";
const PUSH_INTERVAL_MS = 5_000;

let wss: WebSocketServer | null = null;
let stopHeartbeat: (() => void) | null = null;
let pushTimer: ReturnType<typeof setInterval> | null = null;
/** Each watching admin and the period they view (`?since=` on connect, or a `{action:"since"}` message); null = all time. */
const admins = new Map<LiveClient, Date | null>();

async function isAdmin(userId: string): Promise<boolean> {
  const user = await userRepository.findById(userId).catch(() => null);
  return user?.role === "ADMIN";
}

async function buildOverviewMessage(since: Date | null): Promise<string | null> {
  try {
    return JSON.stringify({ type: "users-overview", data: await getLiveUsersOverview({ since }) });
  } catch (error) {
    logger.warn({ error }, "Admin live overview build failed");
    return null;
  }
}

function sendTo(client: LiveClient, message: string): void {
  if (client.readyState !== WebSocket.OPEN) return;
  try {
    client.send(message);
  } catch (error) {
    logger.debug({ error }, "Admin ws send failed");
  }
}

/** Push the board to every connected admin - no-op when nobody is watching (so the heavy per-user aggregation is skipped). */
async function pushOverview(): Promise<void> {
  if (admins.size === 0) return;
  // One build per distinct period being watched, not one per admin.
  const byPeriod = new Map<string, { since: Date | null; clients: LiveClient[] }>();
  for (const [client, since] of admins) {
    const key = since ? since.toISOString() : "all";
    const group = byPeriod.get(key) ?? { since, clients: [] };
    group.clients.push(client);
    byPeriod.set(key, group);
  }
  for (const { since, clients } of byPeriod.values()) {
    const message = await buildOverviewMessage(since);
    if (!message) continue;
    for (const client of clients) sendTo(client, message);
  }
}

async function pushTo(client: LiveClient): Promise<void> {
  const message = await buildOverviewMessage(admins.get(client) ?? null);
  if (message) sendTo(client, message);
}

export function attach(): WebSocketServer {
  wss = new WebSocketServer({ noServer: true });
  stopHeartbeat = startHeartbeat(wss);

  wss.on("connection", (socket: LiveClient, request?: IncomingMessage) => {
    const userId = socket.userId;
    if (!userId) {
      socket.close();
      return;
    }
    void (async () => {
      if (!(await isAdmin(userId))) {
        logger.warn({ userId }, "Non-admin rejected from /ws/admin");
        sendTo(socket, JSON.stringify({ type: "error", message: "Admin access only" }));
        socket.close();
        return;
      }
      admins.set(socket, parseSince(new URL(request?.url ?? "/", "http://localhost").searchParams.get("since")));
      logger.info({ userId, admins: admins.size }, "Admin connected to live user panel");
      await pushTo(socket); // immediate snapshot, don't wait for the tick

      socket.on("message", (data) => {
        try {
          const msg = JSON.parse(data.toString());
          if (msg.action === "refresh") void pushTo(socket);
          if (msg.action === "since") {
            admins.set(socket, parseSince(msg.since));
            void pushTo(socket);
          }
        } catch (err) {
          logger.debug({ err }, "Invalid message from admin ws client");
        }
      });
    })();

    socket.on("close", () => {
      admins.delete(socket);
    });
    socket.on("error", (error) => {
      admins.delete(socket);
      logger.debug({ error }, "Admin ws client error");
    });
  });

  pushTimer = setInterval(() => void pushOverview(), PUSH_INTERVAL_MS);
  logger.info(`Admin live user panel websocket gateway attached at ${WS_PATH}`);
  return wss;
}

export function close(): void {
  if (pushTimer) clearInterval(pushTimer);
  pushTimer = null;
  stopHeartbeat?.();
  stopHeartbeat = null;
  for (const client of admins.keys()) {
    try {
      client.close();
    } catch {
      /* ignore */
    }
  }
  admins.clear();
  wss?.close();
  wss = null;
}
