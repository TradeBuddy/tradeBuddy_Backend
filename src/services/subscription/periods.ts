/**
 * A user's access is a chain of non-overlapping periods. Pure functions - the services read the rows and write the
 * result. Everything is UTC instants; "days" are 24-hour spans from the start instant.
 */

export type PeriodStatus = "TRIAL" | "ACTIVE" | "EXPIRED" | "CANCELLED" | "PENDING_PAYMENT";
export type PeriodSource = "TRIAL" | "PURCHASE" | "ADMIN_GRANT";

export interface PeriodLike {
  id: string;
  status: PeriodStatus;
  source: PeriodSource;
  startAt: Date;
  endAt: Date;
  planId: string;
  renewalReminders: boolean;
  cancelledAt: Date | null;
}

/** Premium features a plan can unlock. Account, settings, billing and existing positions are never behind these. */
export const FEATURES = {
  RADAR: "RADAR",
  OPPORTUNITY_ANALYSIS: "OPPORTUNITY_ANALYSIS",
  OPTION_CHAIN: "OPTION_CHAIN",
  TRADE_TRACKING: "TRADE_TRACKING",
} as const;
export type FeatureKey = (typeof FEATURES)[keyof typeof FEATURES];
export const ALL_FEATURES = Object.values(FEATURES) as FeatureKey[];
export const FEATURE_LABELS: Record<FeatureKey, string> = {
  RADAR: "Opportunity Radar (live signals)",
  OPPORTUNITY_ANALYSIS: "Strategy & opportunity analysis",
  OPTION_CHAIN: "Option chain analytics",
  TRADE_TRACKING: "Track new trades with exit alerts",
};

export const DAY_MS = 86_400_000;
export const addDays = (at: Date, days: number) => new Date(at.getTime() + days * DAY_MS);

const grantsAccess = (period: PeriodLike) => period.status === "TRIAL" || period.status === "ACTIVE";

/** The period giving access right now, if any. */
export function currentPeriod<T extends PeriodLike>(periods: T[], now: Date): T | null {
  return periods.find((period) => grantsAccess(period) && period.startAt <= now && now < period.endAt) ?? null;
}

/** Access periods that start later (renewals bought ahead), soonest first. */
export function upcomingPeriods<T extends PeriodLike>(periods: T[], now: Date): T[] {
  return periods.filter((period) => grantsAccess(period) && period.startAt > now).sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
}

/** When access runs out, following any renewals already bought; null without access. */
export function accessEndsAt(periods: PeriodLike[], now: Date): Date | null {
  let end: Date | null = null;
  const chain = periods.filter((period) => grantsAccess(period) && period.endAt > now).sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
  for (const period of chain) {
    if (period.startAt > (end ?? now)) break; // a gap - access stops at the end of the earlier period
    if (!end || period.endAt > end) end = period.endAt;
  }
  return end;
}

/**
 * Where a newly bought (or granted) paid period starts: right after the last paid or granted period that hasn't
 * ended - so a renewal never overlaps or wastes paid days - or now. A running free trial doesn't count: buying ends it.
 */
export function nextPaidStart(periods: PeriodLike[], now: Date): Date {
  let start = now;
  for (const period of periods) {
    if (period.status !== "ACTIVE" || period.source === "TRIAL") continue;
    if (period.endAt > start) start = period.endAt;
  }
  return start;
}

export function hasUsedTrial(periods: PeriodLike[]): boolean {
  return periods.some((period) => period.source === "TRIAL");
}

/** Whole days left, rounded up ("1 day left" until it ends). */
export function daysLeft(endAt: Date | null, now: Date): number {
  if (!endAt || endAt <= now) return 0;
  return Math.ceil((endAt.getTime() - now.getTime()) / DAY_MS);
}
