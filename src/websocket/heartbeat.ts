import type { WebSocket, WebSocketServer } from "ws";

/** Unanswered pings in a row before a socket is dropped. */
export const MAX_MISSED_PINGS = 2;

/**
 * Standard ws heartbeat: ping every client each interval and terminate any
 * that stopped answering - a sleeping laptop or a dropped network otherwise
 * leaves a half-open socket that is still "sent" every tick and never cleaned up.
 * Returns a stop function.
 *
 * The interval doubles as proxy keepalive: a reverse proxy (nginx et al.)
 * closes an idle upgraded connection on its own read timeout, surfacing as a
 * 1006 drop with no close frame. The ping must therefore fire well inside
 * that window - 15s sits under the common ~30s/60s proxy defaults - or the
 * client sees a reconnect loop during quiet spells (e.g. near the close).
 *
 * A busy server must never blame its clients. When the event loop is blocked
 * past a tick, Node runs this timer *before* it reads the pongs that arrived
 * meanwhile - so every client would look dead and all would be cut at once
 * (every user sees "socket dropped, 1006" together). So: a tick that fires late
 * doesn't count misses (it just pings again), and a socket is dropped only after
 * MAX_MISSED_PINGS unanswered pings in a row.
 */
export function startHeartbeat(wss: WebSocketServer, intervalMs = 15_000): () => void {
  const missed = new WeakMap<WebSocket, number>();
  wss.on("connection", (socket: WebSocket) => {
    missed.set(socket, 0);
    socket.on("pong", () => missed.set(socket, 0));
  });
  let lastTick = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    // Fired late = this process was blocked; the clients' answers are probably sitting unread.
    const late = now - lastTick > intervalMs * 1.5;
    lastTick = now;
    for (const socket of wss.clients) {
      const count = missed.get(socket) ?? 0;
      if (!late && count >= MAX_MISSED_PINGS) {
        socket.terminate();
        continue;
      }
      if (!late) missed.set(socket, count + 1);
      try {
        socket.ping();
      } catch {
        socket.terminate();
      }
    }
  }, intervalMs);
  return () => clearInterval(timer);
}
