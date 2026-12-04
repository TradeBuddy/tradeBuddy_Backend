/**
 * Live evidence for which broker fields actually arrive (audit: "Upstox field
 * names unverified"). Every decoded frame and REST quote is counted by
 * feed type and by which optional fields were present with a real value, so
 * after one live minute GET /admin/system-health shows e.g. "VWAP present in
 * 0% of market frames" instead of anyone having to assume.
 */
type FieldName = "oi" | "iv" | "greeks" | "vwap" | "totalBuySell" | "depth" | "dayOhlc" | "prevClose" | "circuitLimits";

interface Counter {
  frames: number;
  present: Partial<Record<FieldName, number>>;
}

const byFeed = new Map<string, Counter>();
let since = new Date();

export function recordFrame(feedType: string, present: Partial<Record<FieldName, boolean>>): void {
  const counter = byFeed.get(feedType) ?? { frames: 0, present: {} };
  counter.frames++;
  for (const [field, has] of Object.entries(present) as Array<[FieldName, boolean]>) {
    if (has) counter.present[field] = (counter.present[field] ?? 0) + 1;
    else counter.present[field] ??= 0;
  }
  byFeed.set(feedType, counter);
}

export interface FeedFieldReport {
  feedType: string;
  frames: number;
  /** Share (0-1) of this feed type's frames that carried each field with a real value. */
  fieldPresence: Record<string, number>;
  /** Fields that never arrived - consumers of these are running on "unavailable". */
  neverSeen: string[];
}

export function getFeedFieldReport(): { since: string; feeds: FeedFieldReport[] } {
  return {
    since: since.toISOString(),
    feeds: [...byFeed.entries()].map(([feedType, counter]) => ({
      feedType,
      frames: counter.frames,
      fieldPresence: Object.fromEntries(Object.entries(counter.present).map(([field, count]) => [field, Math.round(((count ?? 0) / counter.frames) * 1000) / 1000])),
      neverSeen: Object.entries(counter.present).filter(([, count]) => !count).map(([field]) => field),
    })),
  };
}

export function resetFeedFieldReport(): void {
  byFeed.clear();
  since = new Date();
}
