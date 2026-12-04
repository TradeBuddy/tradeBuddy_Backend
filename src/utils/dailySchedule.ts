import { logger } from "./logger.js";
import { istDateKey } from "./marketHours.js";

/**
 * A once-a-day job at a fixed IST wall-clock time ("16:00"), without a cron
 * dependency. Restart-safe: the job is due whenever today's IST time is past
 * the slot and today's run hasn't completed - so a server that was down at
 * 16:00 runs it as soon as it is back. Retries 30 minutes after a failure.
 */

const IST_OFFSET_MS = 330 * 60_000;
export const RETRY_AFTER_FAILURE_MS = 30 * 60_000;

/** "16:00" -> minutes since midnight. Throws on anything else, so a typo in .env fails loudly at startup. */
export function parseIstTime(value: string): number {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) throw new Error(`Invalid daily time "${value}" - expected HH:MM (24h, IST)`);
  return Number(match[1]) * 60 + Number(match[2]);
}

function istMinutes(now: Date): number {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes();
}

export interface DailyJobState {
  /** IST date of the last run that finished the day's work. */
  completedDay: string | null;
  /** No new attempt before this (epoch ms) - set after a failure. */
  retryAt: number;
  running: boolean;
}

export function isDailyRunDue(now: Date, atMinutes: number, state: DailyJobState): boolean {
  return !state.running && istMinutes(now) >= atMinutes && state.completedDay !== istDateKey(now) && now.getTime() >= state.retryAt;
}

/**
 * Runs `task` once per IST day at `at`. The task returns true when the day's
 * work is done, or false to run again on the next check (e.g. a backlog
 * bigger than one run). Returns a stop function.
 */
export function startDailyIstJob(
  name: string,
  at: string,
  task: () => Promise<boolean>,
  options: { checkEveryMs?: number; now?: () => Date } = {}
): () => void {
  const atMinutes = parseIstTime(at);
  const clock = options.now ?? (() => new Date());
  const state: DailyJobState = { completedDay: null, retryAt: 0, running: false };

  const tick = async () => {
    const now = clock();
    if (!isDailyRunDue(now, atMinutes, state)) return;
    state.running = true;
    try {
      if (await task()) state.completedDay = istDateKey(now);
    } catch (error) {
      state.retryAt = now.getTime() + RETRY_AFTER_FAILURE_MS;
      logger.error({ error, job: name }, "Daily job failed - retrying in 30 minutes");
    } finally {
      state.running = false;
    }
  };

  logger.info({ job: name, at: `${at} IST` }, "Daily job scheduled");
  const timer = setInterval(() => void tick(), options.checkEveryMs ?? 60_000);
  void tick();
  return () => clearInterval(timer);
}
