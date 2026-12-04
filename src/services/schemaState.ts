import { logger } from "../utils/logger.js";

/**
 * Whether the database has every table/column this build writes to. Set by
 * systemHealth's schema check (startup + every few minutes). While false,
 * writes that depend on unapplied migrations are skipped with ONE warning
 * instead of failing on every scan. Unknown (not yet checked) counts as current.
 */
let current = true;
let warned = false;

export function setSchemaCurrent(value: boolean, missing: string[] = []): void {
  current = value;
  if (!value && !warned) {
    warned = true;
    logger.error({ missing }, "Schema behind this build - prediction snapshots, tracked trades and IV history are paused until `npm run prisma:deploy`");
  }
  if (value) warned = false;
}

export function isSchemaCurrent(): boolean {
  return current;
}
