/** A new READY label needs sustained qualification, not one favourable tick. */
export const READY_CONFIRM_MS = 15_000;
/**
 * Longest gap between two scans that still counts as one continuous window. A user's own scan (trader types the
 * shared scan can't serve) refreshes every OWN_SCAN_LIST_TTL_MS (60 s) on the next 30 s broadcast - gaps of 60-90 s.
 * At 60 s every such window reset before it could confirm, so those setups never showed as Ready. A feed outage is
 * caught by data quality (READY_DATA_GRACE_MS), not by this.
 */
export const READY_MAX_GAP_MS = 150_000;
/** Scans in a row that may dip just under the READY cutoff without restarting the window (they never count toward it). */
export const READY_MISS_GRACE = 1;
/** How long a setup's data may be briefly unreliable (a feed hiccup across scans) before its confirmation restarts. */
export const READY_DATA_GRACE_MS = 20_000;

export interface ReadyWindow { since: number; lastAt: number; scans: number; missed?: number }

/**
 * `reset`: the scan failed for a reason other than its score or its data (safe mode, a pause, decay, a held-back
 * reason) - the window restarts at once. A score dip gets READY_MISS_GRACE scans; a data glitch (`dataGlitch`) gets
 * READY_DATA_GRACE_MS; changed contracts arrive as no `previous`.
 */
export function confirmRadarReady(candidate: boolean, now: number, previous?: ReadyWindow | null, options: { reset?: boolean; dataGlitch?: boolean } = {}): { confirmed: boolean; window: ReadyWindow | null } {
  const continuous = !!previous && now >= previous.lastAt && now - previous.lastAt <= READY_MAX_GAP_MS;
  if (!candidate) {
    // A data glitch (feed hiccup) keeps the window for up to READY_DATA_GRACE_MS, however many scans it spans.
    const dataGrace = options.dataGlitch === true && continuous && now - previous.lastAt <= READY_DATA_GRACE_MS;
    const graced = !options.reset && continuous && (dataGrace || (previous.missed ?? 0) < READY_MISS_GRACE);
    return { confirmed: false, window: graced ? { ...previous, missed: (previous.missed ?? 0) + 1 } : null };
  }
  const window = continuous
    ? { since: previous.since, lastAt: now, scans: previous.scans + (now > previous.lastAt ? 1 : 0), missed: 0 }
    : { since: now, lastAt: now, scans: 1, missed: 0 };
  return { confirmed: window.scans >= 2 && now - window.since >= READY_CONFIRM_MS, window };
}
