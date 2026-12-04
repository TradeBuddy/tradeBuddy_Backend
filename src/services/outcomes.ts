/**
 * Outcome analytics for locked trades: what each one did and when, and what the
 * user's record says about timing - entry window, holding time, reaction to the
 * target alert, how much of the best value was kept. Pure functions over stored
 * values; nothing is inferred that wasn't recorded. Small samples are labelled,
 * never dressed up as a pattern.
 */

const MINUTE = 60_000;
/** Below this many trades a breakdown is shown but no insight is drawn from it. */
export const MIN_SAMPLE = 3;

export interface OutcomeInput {
  id: string;
  underlyingSymbol: string;
  strategy: string;
  lockKind: string;
  tradeState: string;
  monitorStatus: string;
  lots: number;
  lockedAt: Date;
  enteredAt: Date | null;
  closedAt: Date | null;
  archivedAt: Date | null;
  peakPnl: number;
  peakAt: Date | null;
  troughPnl: number | null;
  troughAt: Date | null;
  targetReachedAt: Date | null;
  firstTargetAlert: { at: Date; pnl: number | null } | null;
  final: { value: number | null; kind: string };
}

export type VerdictCode = "OPEN" | "NEAR_PEAK" | "PROFIT" | "GAVE_BACK" | "WAS_UP" | "LOSS" | "NO_FINAL";
export const VERDICT_LABEL: Record<VerdictCode, string> = {
  OPEN: "Still running",
  NEAR_PEAK: "Closed near its best",
  PROFIT: "Profit - some left on the table",
  GAVE_BACK: "Hit target, gave most of it back",
  WAS_UP: "Was in profit, ended in a loss",
  LOSS: "Loss - it never really worked",
  NO_FINAL: "No final value recorded",
};

export interface OutcomeTiming {
  /** Entry for a position, lock for an idea. */
  startedAt: string;
  /** Close, expiry or archive - null while running. */
  endedAt: string | null;
  heldMinutes: number;
  toPeakMinutes: number | null;
  toTargetMinutes: number | null;
  /** How long after the best value it was closed - time spent giving it back. */
  afterPeakMinutes: number | null;
  /** First profit-target alert -> close: how fast the alert was acted on. */
  alertToExitMinutes: number | null;
  /** IST entry window (see SESSIONS). */
  session: SessionKey;
}

export interface OutcomeItemTiming {
  timing: OutcomeTiming;
  /** Final as a share of the best value seen (only when that was a profit). */
  capturePercent: number | null;
  verdict: { code: VerdictCode; label: string };
  open: boolean;
}

/** NSE session windows (IST) an entry falls in. */
export const SESSIONS = [
  { key: "OPEN", label: "Opening (9:15-10:30)", from: 9 * 60 + 15, to: 10 * 60 + 30 },
  { key: "MORNING", label: "Morning (10:30-12:00)", from: 10 * 60 + 30, to: 12 * 60 },
  { key: "MIDDAY", label: "Midday (12:00-13:30)", from: 12 * 60, to: 13 * 60 + 30 },
  { key: "CLOSE", label: "Last 2 hours (13:30-15:30)", from: 13 * 60 + 30, to: 15 * 60 + 30 },
  { key: "OFF", label: "Outside market hours", from: -1, to: -1 },
] as const;
export type SessionKey = (typeof SESSIONS)[number]["key"];

/** Holding-time buckets for closed positions. */
export const HOLDS = [
  { key: "UNDER_1H", label: "Under 1 hour", max: 60 },
  { key: "SAME_DAY", label: "1 hour - 1 day", max: 24 * 60 },
  { key: "DAYS", label: "1 - 3 days", max: 3 * 24 * 60 },
  { key: "LONGER", label: "More than 3 days", max: Infinity },
] as const;

const round = (value: number) => Math.round(value * 100) / 100;
const minutes = (from: Date | null, to: Date | null) => (from && to ? Math.max(0, Math.round((to.getTime() - from.getTime()) / MINUTE)) : null);
const avg = (values: number[]) => (values.length ? round(values.reduce((a, b) => a + b, 0) / values.length) : null);
const isFinished = (item: OutcomeInput) => item.tradeState === "EXITED" || item.closedAt !== null || item.archivedAt !== null || ["EXPIRED", "CLOSED", "ARCHIVED"].includes(item.monitorStatus);

export function sessionOf(at: Date): SessionKey {
  const ist = new Date(at.getTime() + 330 * MINUTE);
  const day = ist.getUTCDay();
  const minuteOfDay = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  if (day === 0 || day === 6) return "OFF";
  return SESSIONS.find((s) => s.from >= 0 && minuteOfDay >= s.from && minuteOfDay < s.to)?.key ?? "OFF";
}

export function verdictOf(final: number | null, peak: number, targetReached: boolean, open: boolean): VerdictCode {
  if (open) return "OPEN";
  if (final === null) return "NO_FINAL";
  if (peak > 0 && final >= 0.8 * peak) return "NEAR_PEAK";
  if (final > 0) return targetReached && final < 0.5 * peak ? "GAVE_BACK" : "PROFIT";
  if (peak > 0 && peak >= Math.abs(final) * 0.5) return targetReached ? "GAVE_BACK" : "WAS_UP";
  return "LOSS";
}

/** Timing, capture and verdict for one trade. */
export function describeOutcome(item: OutcomeInput, now: Date): OutcomeItemTiming {
  const open = !isFinished(item);
  const start = item.tradeState === "IDEA" ? item.lockedAt : item.enteredAt ?? item.lockedAt;
  const end = open ? null : item.closedAt ?? item.archivedAt ?? null;
  const final = item.final.value;
  // A target alert from before the entry (while it was only watched) says nothing about reacting to it as a position.
  const alertAt = item.firstTargetAlert && item.firstTargetAlert.at.getTime() >= start.getTime() ? item.firstTargetAlert.at : null;
  return {
    timing: {
      startedAt: start.toISOString(),
      endedAt: end ? end.toISOString() : null,
      heldMinutes: minutes(start, end ?? now) ?? 0,
      toPeakMinutes: item.peakPnl > 0 ? minutes(start, item.peakAt) : null,
      toTargetMinutes: minutes(start, item.targetReachedAt),
      afterPeakMinutes: item.peakPnl > 0 ? minutes(item.peakAt, end) : null,
      alertToExitMinutes: item.tradeState === "EXITED" ? minutes(alertAt, end) : null,
      session: sessionOf(start),
    },
    capturePercent: !open && final !== null && item.peakPnl > 0 ? Math.round((final / item.peakPnl) * 100) : null,
    verdict: { code: verdictOf(final, item.peakPnl, item.targetReachedAt !== null, open), label: VERDICT_LABEL[verdictOf(final, item.peakPnl, item.targetReachedAt !== null, open)] },
    open,
  };
}

type Described = OutcomeInput & OutcomeItemTiming;

export interface GroupStats { count: number; wins: number; winRate: number | null; total: number; avg: number | null }

function stats(rows: Described[]): GroupStats {
  const values = rows.map((row) => row.final.value).filter((v): v is number => v !== null);
  const wins = values.filter((v) => v > 0).length;
  return { count: values.length, wins, winRate: values.length ? Math.round((wins / values.length) * 100) : null, total: round(values.reduce((a, b) => a + b, 0)), avg: avg(values) };
}

const fmtMinutes = (value: number) => (value < 60 ? `${Math.round(value)} min` : value < 24 * 60 ? `${round(value / 60)} h` : `${round(value / (24 * 60))} days`);
const inr = (value: number) => `${value < 0 ? "-" : ""}₹${Math.abs(Math.round(value)).toLocaleString("en-IN")}`;

/** Every aggregate the Outcomes tab shows, plus plain-language insights where the sample allows one. */
export function summarizeOutcomes(inputs: OutcomeInput[], now: Date) {
  const items: Described[] = inputs.map((item) => ({ ...item, ...describeOutcome(item, now) }));
  // Realized positions are the record; ideas are what the setups did on their own (simulated).
  const positions = items.filter((item) => item.tradeState === "EXITED" && item.final.kind === "REALIZED" && item.final.value !== null);
  const ideas = items.filter((item) => item.tradeState === "IDEA");
  const finishedIdeas = ideas.filter((item) => !item.open && item.final.value !== null);

  const wins = positions.map((p) => p.final.value as number).filter((v) => v > 0);
  const losses = positions.map((p) => p.final.value as number).filter((v) => v <= 0);
  const grossLoss = -losses.reduce((a, b) => a + b, 0);
  const captures = positions.map((p) => p.capturePercent).filter((v): v is number => v !== null);
  const reactions = positions.map((p) => p.timing.alertToExitMinutes).filter((v): v is number => v !== null);
  const afterPeak = positions.map((p) => p.timing.afterPeakMinutes).filter((v): v is number => v !== null);

  const record = {
    ...stats(positions),
    avgWin: avg(wins),
    avgLoss: avg(losses),
    /** Gross profit / gross loss; null with no losses yet. */
    profitFactor: grossLoss > 0 ? round(wins.reduce((a, b) => a + b, 0) / grossLoss) : null,
    best: positions.length ? Math.max(...positions.map((p) => p.final.value as number)) : null,
    worst: positions.length ? Math.min(...positions.map((p) => p.final.value as number)) : null,
    avgHeldMinutes: avg(positions.map((p) => p.timing.heldMinutes)),
    avgToPeakMinutes: avg(positions.map((p) => p.timing.toPeakMinutes).filter((v): v is number => v !== null)),
    avgCapturePercent: avg(captures),
    avgAfterPeakMinutes: avg(afterPeak),
    avgAlertToExitMinutes: avg(reactions),
  };

  const ideaRecord = {
    count: ideas.length,
    finished: finishedIdeas.length,
    reachedTarget: ideas.filter((item) => item.targetReachedAt).length,
    targetRate: ideas.length ? Math.round((ideas.filter((item) => item.targetReachedAt).length / ideas.length) * 100) : null,
    avgToTargetMinutes: avg(ideas.map((item) => item.timing.toTargetMinutes).filter((v): v is number => v !== null)),
    avgToPeakMinutes: avg(ideas.map((item) => item.timing.toPeakMinutes).filter((v): v is number => v !== null)),
    ...(({ winRate, avg: avgFinal }) => ({ winRate, avgFinal }))(stats(finishedIdeas)),
  };

  const bySession = SESSIONS.map((session) => {
    const inSession = (row: Described) => row.timing.session === session.key;
    const sessionIdeas = ideas.filter(inSession);
    return {
      key: session.key,
      label: session.label,
      positions: stats(positions.filter(inSession)),
      ideas: { count: sessionIdeas.length, reachedTarget: sessionIdeas.filter((item) => item.targetReachedAt).length },
    };
  }).filter((row) => row.positions.count > 0 || row.ideas.count > 0);

  let floor = 0;
  const byHold = HOLDS.map((hold) => {
    const low = floor;
    floor = hold.max;
    return { key: hold.key, label: hold.label, ...stats(positions.filter((p) => p.timing.heldMinutes >= low && p.timing.heldMinutes < hold.max)) };
  }).filter((row) => row.count > 0);

  const strategies = [...new Set(items.map((item) => item.strategy))];
  const byStrategy = strategies
    .map((strategy) => {
      const own = (row: Described) => row.strategy === strategy;
      const strategyIdeas = ideas.filter(own);
      return {
        strategy,
        positions: stats(positions.filter(own)),
        ideas: { count: strategyIdeas.length, reachedTarget: strategyIdeas.filter((item) => item.targetReachedAt).length },
      };
    })
    .sort((a, b) => b.positions.total - a.positions.total || b.ideas.count - a.ideas.count);

  const verdicts = (Object.keys(VERDICT_LABEL) as VerdictCode[])
    .map((code) => ({ code, label: VERDICT_LABEL[code], count: items.filter((item) => item.verdict.code === code).length }))
    .filter((row) => row.count > 0);

  // Plain-language reads - only from enough trades, and worded as what happened, never as a promise.
  const insights: string[] = [];
  if (positions.length >= MIN_SAMPLE) {
    const sessions = bySession.filter((row) => row.positions.count >= MIN_SAMPLE);
    if (sessions.length >= 2) {
      const best = [...sessions].sort((a, b) => (b.positions.avg ?? 0) - (a.positions.avg ?? 0))[0];
      const worst = [...sessions].sort((a, b) => (a.positions.avg ?? 0) - (b.positions.avg ?? 0))[0];
      if (best.key !== worst.key) insights.push(`Entries in the ${best.label.toLowerCase()} window did best (${best.positions.wins} of ${best.positions.count} won, ${inr(best.positions.avg ?? 0)} on average); the ${worst.label.toLowerCase()} window did worst (${inr(worst.positions.avg ?? 0)} on average).`);
    }
    if (record.avgCapturePercent !== null && captures.length >= MIN_SAMPLE && record.avgCapturePercent < 60) {
      insights.push(`You kept ${Math.round(record.avgCapturePercent)}% of the best value on average${record.avgAfterPeakMinutes !== null ? `, closing about ${fmtMinutes(record.avgAfterPeakMinutes)} after the peak` : ""}. The trailing floor and partial booking are there to keep more of it.`);
    }
    if (reactions.length >= MIN_SAMPLE && record.avgAlertToExitMinutes !== null && record.avgAlertToExitMinutes > 30) {
      insights.push(`After a profit-target alert you took ${fmtMinutes(record.avgAlertToExitMinutes)} on average to close. Acting sooner usually keeps more of the target.`);
    }
    const holds = byHold.filter((row) => row.count >= MIN_SAMPLE);
    if (holds.length >= 2) {
      const best = [...holds].sort((a, b) => (b.avg ?? 0) - (a.avg ?? 0))[0];
      insights.push(`Positions held ${best.label.toLowerCase()} did best: ${best.wins} of ${best.count} won, ${inr(best.avg ?? 0)} on average.`);
    }
    if (record.avgWin !== null && record.avgLoss !== null && Math.abs(record.avgLoss) > record.avgWin * 1.5) {
      insights.push(`Your average loss (${inr(record.avgLoss)}) is much bigger than your average win (${inr(record.avgWin)}) - check that risk limits are honoured when they alert.`);
    }
  }
  if (ideas.length >= MIN_SAMPLE && ideaRecord.targetRate !== null && ideaRecord.avgToTargetMinutes !== null && ideaRecord.reachedTarget >= MIN_SAMPLE) {
    insights.push(`${ideaRecord.reachedTarget} of ${ideas.length} watched setups reached their target, taking ${fmtMinutes(ideaRecord.avgToTargetMinutes)} on average.`);
  }
  if (insights.length === 0) insights.push(positions.length + ideas.length < MIN_SAMPLE ? "Not enough finished trades yet to read a pattern - insights appear after a few more." : "No clear timing pattern yet - results are spread evenly across windows and holding times.");

  return { items, record, ideaRecord, bySession, byHold, byStrategy, verdicts, insights, sampleNote: positions.length < MIN_SAMPLE ? `Only ${positions.length} closed position${positions.length === 1 ? "" : "s"} so far - treat these numbers as an early read.` : null };
}
