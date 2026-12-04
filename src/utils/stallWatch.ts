import { logger } from "./logger.js";

/**
 * Finding what freezes the server. Node runs everything on one thread: while a heavy job computes, no request is
 * answered and no websocket ping is read (users see slow pages and socket drops). Background jobs are tracked here,
 * and a 1-second watchdog logs any stall with the jobs that were running - or had just finished - during it.
 */

interface Job { name: string; startedAt: number; endedAt?: number }
const running = new Map<number, Job>();
const recent: Job[] = [];
let seq = 0;
const RECENT_MAX = 50;
/** A job this long is logged on its own, stall or not. */
const SLOW_JOB_MS = 10_000;

export async function trackJob<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const id = ++seq;
  const job: Job = { name, startedAt: Date.now() };
  running.set(id, job);
  try {
    return await fn();
  } finally {
    running.delete(id);
    job.endedAt = Date.now();
    recent.push(job);
    if (recent.length > RECENT_MAX) recent.shift();
    const ms = job.endedAt - job.startedAt;
    if (ms >= SLOW_JOB_MS) logger.warn({ job: name, durationMs: ms }, "Slow background job");
  }
}

/** Jobs running now, or that ran at any point since `since` - the suspects for a stall that just ended. */
export function jobsDuring(since: number, now = Date.now()): string[] {
  const label = (job: Job) => `${job.name} (${Math.round(((job.endedAt ?? now) - job.startedAt) / 100) / 10}s${job.endedAt ? "" : ", running"})`;
  return [...[...running.values()], ...recent.filter((job) => (job.endedAt ?? now) >= since)].map(label);
}

/**
 * Logs whenever the event loop was blocked for `warnAfterMs` or more: a 1-second timer that fires late by that much
 * means nothing else could run meanwhile. Returns the stop function.
 */
export function startStallWatch({ checkEveryMs = 1_000, warnAfterMs = 2_000 } = {}): () => void {
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    const stallMs = now - last - checkEveryMs;
    last = now;
    if (stallMs >= warnAfterMs) {
      logger.warn({ stallMs, jobs: jobsDuring(now - stallMs - checkEveryMs, now) }, "Event loop stalled - requests and websockets were frozen");
    }
  }, checkEveryMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Test hook. */
export function resetStallWatch(): void {
  running.clear();
  recent.length = 0;
}
