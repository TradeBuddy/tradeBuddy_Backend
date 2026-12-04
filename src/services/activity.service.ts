/**
 * In-memory "last seen" per user, for the admin live panel's active/inactive dot.
 * Touched by every authenticated request (auth.middleware) and by a live websocket
 * connection. A user counts as active if seen within ACTIVE_WINDOW_MS. Memory-only:
 * it is presence, not a durable record, so a restart simply starts everyone "offline"
 * until their next request - which is correct.
 */

const lastSeen = new Map<string, number>();

/** Seen this user within this window => shown as active. */
export const ACTIVE_WINDOW_MS = 60_000;
/** Cap the map so it can never grow without bound. */
const MAX_TRACKED = 50_000;

export function touch(userId: string | undefined | null, now = Date.now()): void {
  if (!userId) return;
  lastSeen.set(userId, now);
  if (lastSeen.size > MAX_TRACKED) {
    // Drop the oldest entries (insertion order) - they are the least recently active.
    const excess = lastSeen.size - MAX_TRACKED;
    let i = 0;
    for (const key of lastSeen.keys()) {
      if (i++ >= excess) break;
      lastSeen.delete(key);
    }
  }
}

export function lastSeenAt(userId: string): number | null {
  return lastSeen.get(userId) ?? null;
}

export function isActive(userId: string, now = Date.now(), windowMs = ACTIVE_WINDOW_MS): boolean {
  const t = lastSeen.get(userId);
  return t !== undefined && now - t <= windowMs;
}

/** Ids seen within the window (used to count how many users are online). */
export function activeUserIds(now = Date.now(), windowMs = ACTIVE_WINDOW_MS): Set<string> {
  const out = new Set<string>();
  for (const [id, t] of lastSeen) if (now - t <= windowMs) out.add(id);
  return out;
}

/** Test hook. */
export function resetActivity(): void {
  lastSeen.clear();
}
