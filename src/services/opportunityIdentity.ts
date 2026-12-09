import { createHash } from "node:crypto";

/**
 * Market-opportunity identity and duplicate-signal protection (V2.3 AP-02; added 2026-12-09). Pure.
 *
 * "Do not assume a new scan represents a new opportunity." Two entries share an identity when they come from the same
 * strategy version, instrument, direction and session AND the same breakout episode - the contiguous run of bars that
 * stayed beyond the entry threshold in that direction. Price must fall back inside the threshold and break out again
 * for a NEW episode (a fresh confirmed breakout) to exist. Duplicate protection blocks a second entry on the same
 * identity regardless of which research re-entry variant (A-F below) is in force.
 *
 * Backstops: the persisted per-user identity record (autopilot state) and the unique TrackedTrade.activeLockKey index,
 * which stops two concurrent locks of the same structure.
 */

export interface OpportunityIdentityInput {
  strategy: string;
  strategyVersion: string;
  symbol: string;
  direction: "LONG" | "SHORT" | "CE" | "PE";
  /** IST session date (YYYY-MM-DD). */
  session: string;
  /** Index (0-based, in today's bars) of the first bar of the breakout episode the signal belongs to. */
  episodeStartBar: number;
  /** Market-structure tag known at the signal (e.g. regime / trend label); part of the record, not of the key. */
  marketStructure?: string | null;
}

export interface OpportunityRecord extends OpportunityIdentityInput {
  identity: string;
  /** Epoch ms of the signal bar. */
  signalAt: number;
  /** Bars the episode had lasted at the signal (confirmation length). */
  episodeBars?: number;
  /** Filled once the entry closes. */
  outcome?: "WIN" | "LOSS" | "FLAT" | null;
}

/** Stable key: hash of strategy@version|symbol|direction|session|episode. Pure. */
export function opportunityIdentity(input: OpportunityIdentityInput): string {
  const raw = [input.strategy, input.strategyVersion, input.symbol.toUpperCase(), input.direction, input.session, `ep${input.episodeStartBar}`].join("|");
  return `opp:${createHash("sha256").update(raw).digest("hex").slice(0, 20)}`;
}

/**
 * First bar of the breakout episode the LAST close belongs to: walk back while each close stayed at least `threshold`
 * (fraction) beyond the day open in `direction`. Null when the last close is not beyond the threshold. Pure.
 */
export function breakoutEpisodeStart(closes: number[], dayOpen: number, direction: "UP" | "DOWN", threshold: number): number | null {
  if (!(dayOpen > 0) || closes.length === 0) return null;
  const beyond = (c: number) => (direction === "UP" ? c / dayOpen - 1 >= threshold : 1 - c / dayOpen >= threshold);
  let i = closes.length - 1;
  if (!beyond(closes[i])) return null;
  while (i > 0 && beyond(closes[i - 1])) i--;
  return i;
}

/** Duplicate-signal protection: a reason to block, or null. Independent of the re-entry variant. Pure. */
export function duplicateSignalBlock(identity: string, seen: ReadonlyArray<Pick<OpportunityRecord, "identity">>): string | null {
  return seen.some((r) => r.identity === identity) ? `DUPLICATE_SIGNAL: an entry was already taken on this breakout (${identity})` : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Re-entry research variants (AP-02 table). RESEARCH ONLY - not wired into live entries; the live baseline is A.
// ---------------------------------------------------------------------------------------------------------------

/** Variant E: a fresh breakout counts as confirmed after this many consecutive bars beyond the threshold. */
export const E_CONFIRM_BARS = 2;

export type ReentryVariant = "A" | "B" | "C" | "D" | "E" | "F";

export const REENTRY_VARIANTS: Readonly<Record<ReentryVariant, string>> = Object.freeze({
  A: "Existing baseline (one try per checkpoint while none is open)",
  B: "Maximum one trade per day",
  C: "No re-entry after a loss",
  D: "Maximum two trades per day",
  E: "Re-entry only after a fresh confirmed breakout",
  F: "Re-entry only after a meaningful regime change",
});

/**
 * Would research variant `variant` allow this candidate, given today's earlier entries on the same strategy, symbol
 * and direction (chronological)? Duplicate protection is applied separately and always. Pure.
 */
export function reentryAllowed(variant: ReentryVariant, today: ReadonlyArray<OpportunityRecord>, candidate: OpportunityRecord): { allowed: boolean; reason: string | null } {
  const last = today[today.length - 1];
  switch (variant) {
    case "A":
      return { allowed: true, reason: null };
    case "B":
      return today.length >= 1 ? { allowed: false, reason: "variant B: one trade per day already taken" } : { allowed: true, reason: null };
    case "C":
      return today.some((r) => r.outcome === "LOSS") ? { allowed: false, reason: "variant C: no re-entry after a loss" } : { allowed: true, reason: null };
    case "D":
      return today.length >= 2 ? { allowed: false, reason: "variant D: two trades per day already taken" } : { allowed: true, reason: null };
    case "E":
      if (!last) return { allowed: true, reason: null };
      if (last.episodeStartBar === candidate.episodeStartBar) return { allowed: false, reason: "variant E: no fresh breakout since the last entry" };
      return (candidate.episodeBars ?? 0) >= E_CONFIRM_BARS ? { allowed: true, reason: null } : { allowed: false, reason: `variant E: the fresh breakout is not yet confirmed by ${E_CONFIRM_BARS} bars` };
    case "F":
      return last && (last.marketStructure ?? null) === (candidate.marketStructure ?? null) ? { allowed: false, reason: "variant F: market regime unchanged since the last entry" } : { allowed: true, reason: null };
  }
}
