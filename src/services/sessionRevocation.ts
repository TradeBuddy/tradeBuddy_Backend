import { env } from "../config/env.js";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";

/**
 * Signs out every session issued before a password change. A JWT can't be withdrawn, so each one is checked against the
 * account's passwordChangedAt: a token issued (iat, whole seconds) before it is refused. Looked up at most once a
 * minute per account; a change made in this process is known at once.
 */

type Lookup = (userId: string) => Promise<Date | null>;

const dbLookup: Lookup = async (userId) =>
  (await prisma.user.findUnique({ where: { id: userId }, select: { passwordChangedAt: true } }))?.passwordChangedAt ?? null;

// Tests run without a database: no recorded change unless a test supplies its own lookup.
let lookup: Lookup = env.nodeEnv === "test" ? async () => null : dbLookup;

const TTL_MS = 60_000;
const MAX_ENTRIES = 50_000;
const cutoffs = new Map<string, { cutoffMs: number | null; at: number }>();

const remember = (userId: string, cutoffMs: number | null) => {
  cutoffs.delete(userId);
  cutoffs.set(userId, { cutoffMs, at: Date.now() });
  if (cutoffs.size > MAX_ENTRIES) cutoffs.delete(cutoffs.keys().next().value!);
};

const revokedBy = (cutoffMs: number | null, issuedAtSec: number | undefined) =>
  cutoffMs !== null && issuedAtSec !== undefined && issuedAtSec < Math.floor(cutoffMs / 1000);

/** Records a password change made now, so older sessions stop working immediately. */
export function noteSessionCutoff(userId: string, changedAt: Date): void {
  remember(userId, changedAt.getTime());
}

/** Whether a token issued at `issuedAtSec` predates the account's last password change. Fails open if the lookup errors. */
export async function isSessionRevoked(userId: string, issuedAtSec: number | undefined): Promise<boolean> {
  const cached = cutoffs.get(userId);
  if (cached && Date.now() - cached.at < TTL_MS) return revokedBy(cached.cutoffMs, issuedAtSec);
  try {
    const changedAt = await lookup(userId);
    remember(userId, changedAt?.getTime() ?? null);
    return revokedBy(changedAt?.getTime() ?? null, issuedAtSec);
  } catch (error) {
    logger.warn({ error, userId }, "Could not check whether the session predates a password change - allowing it");
    return cached ? revokedBy(cached.cutoffMs, issuedAtSec) : false;
  }
}

/** The synchronous check for websocket handshakes: what this process knows, without a lookup. */
export function isSessionRevokedCached(userId: string, issuedAtSec: number | undefined): boolean {
  return revokedBy(cutoffs.get(userId)?.cutoffMs ?? null, issuedAtSec);
}

/** For tests. */
export function resetSessionRevocation(next?: Lookup): void {
  cutoffs.clear();
  lookup = next ?? (env.nodeEnv === "test" ? async () => null : dbLookup);
}
