import { logger } from "../utils/logger.js";
import { env } from "../config/env.js";

/**
 * Safe mode (rulebook Part 76). Escalates immediately when the system's own
 * inputs look unreliable, and steps back down one level at a time only
 * after the triggering conditions have stayed clear for RECOVERY_MS - so a
 * flapping condition can't flap the policy.
 *
 *   NORMAL  - standard thresholds.
 *   CAUTION - READY needs +10 score; unlimited-risk / ratio structures off.
 *   SAFE    - nothing can be READY (WATCH at most); defined-risk only.
 *
 * An admin can pin a level manually (with an optional expiry).
 */
export type SafeModeLevel = "NORMAL" | "CAUTION" | "SAFE";

export interface SafeModeSignals {
  /** Share of scanned underlyings whose data was STALE/POOR this scan (null = market closed / nothing scanned). */
  degradedSymbolRatio: number | null;
  feedDisconnectsLast10Min: number;
  /** Rejected / total ticks since the last evaluation (null = no ticks). */
  rejectedTickRatio: number | null;
  driftDetected: boolean;
  vixSpike: boolean;
}

export interface SafeModePolicy {
  level: SafeModeLevel;
  source: "AUTO" | "MANUAL";
  /** Added to the READY score cutoff. */
  readyScoreBoost: number;
  allowUnlimitedRisk: boolean;
  allowReady: boolean;
  reasons: string[];
  since: string;
}

const RECOVERY_MS = env.safeMode.recoveryMs;
const ORDER: Record<SafeModeLevel, number> = { NORMAL: 0, CAUTION: 1, SAFE: 2 };
const LEVELS: SafeModeLevel[] = ["NORMAL", "CAUTION", "SAFE"];

let autoLevel: SafeModeLevel = "NORMAL";
let autoReasons: string[] = [];
let autoSince = Date.now();
let lowerTargetSince: number | null = null;
let manual: { level: SafeModeLevel; until: number | null; by: string; since: number } | null = null;

export function targetLevel(signals: SafeModeSignals): { level: SafeModeLevel; reasons: string[] } {
  const safe: string[] = [];
  const caution: string[] = [];

  if (signals.degradedSymbolRatio !== null && signals.degradedSymbolRatio >= 0.5) safe.push(`${Math.round(signals.degradedSymbolRatio * 100)}% of underlyings have stale/poor data`);
  else if (signals.degradedSymbolRatio !== null && signals.degradedSymbolRatio >= 0.25) caution.push(`${Math.round(signals.degradedSymbolRatio * 100)}% of underlyings have stale/poor data`);

  if (signals.feedDisconnectsLast10Min >= 5) safe.push(`Market feed disconnected ${signals.feedDisconnectsLast10Min} times in 10 minutes`);
  else if (signals.feedDisconnectsLast10Min >= 3) caution.push(`Market feed disconnected ${signals.feedDisconnectsLast10Min} times in 10 minutes`);

  if (signals.rejectedTickRatio !== null && signals.rejectedTickRatio >= 0.05) caution.push(`${Math.round(signals.rejectedTickRatio * 100)}% of incoming ticks were invalid`);
  if (signals.driftDetected) caution.push("Model performance drift detected");
  if (signals.vixSpike) caution.push("India VIX spike");

  if (safe.length > 0) return { level: "SAFE", reasons: [...safe, ...caution] };
  if (caution.length > 0) return { level: "CAUTION", reasons: caution };
  return { level: "NORMAL", reasons: [] };
}

/** Feed this scan's signals in; returns the resulting effective policy. */
export function evaluateSafeMode(signals: SafeModeSignals, now = Date.now()): SafeModePolicy {
  const target = targetLevel(signals);

  if (ORDER[target.level] > ORDER[autoLevel]) {
    logger.warn({ from: autoLevel, to: target.level, reasons: target.reasons }, "Safe mode escalated");
    autoLevel = target.level;
    autoReasons = target.reasons;
    autoSince = now;
    lowerTargetSince = null;
  } else if (ORDER[target.level] < ORDER[autoLevel]) {
    lowerTargetSince ??= now;
    // Say what is true now - not the trigger that has since cleared.
    const minutesLeft = Math.max(1, Math.ceil((RECOVERY_MS - (now - lowerTargetSince)) / 60_000));
    autoReasons = [`Recovering - ${target.reasons.length ? target.reasons.join("; ") : "data and feed are back to normal"}; steps down in about ${minutesLeft} min if it stays that way`];
    if (now - lowerTargetSince >= RECOVERY_MS) {
      const stepped = LEVELS[ORDER[autoLevel] - 1];
      logger.info({ from: autoLevel, to: stepped }, "Safe mode stepped down after recovery window");
      autoLevel = stepped;
      autoReasons = stepped === "NORMAL" ? [] : [`Recovering (conditions clear since ${new Date(lowerTargetSince).toISOString()})`];
      autoSince = now;
      lowerTargetSince = stepped === target.level ? null : now;
    }
  } else {
    lowerTargetSince = null;
    if (target.reasons.length > 0) autoReasons = target.reasons;
  }

  return getSafeModePolicy(now);
}

function policyFor(level: SafeModeLevel, source: SafeModePolicy["source"], reasons: string[], since: number): SafeModePolicy {
  return {
    level,
    source,
    readyScoreBoost: level === "CAUTION" ? 10 : 0,
    allowUnlimitedRisk: level === "NORMAL",
    allowReady: level !== "SAFE",
    reasons,
    since: new Date(since).toISOString(),
  };
}

export function getSafeModePolicy(now = Date.now()): SafeModePolicy {
  if (manual && (manual.until === null || manual.until > now)) {
    return policyFor(manual.level, "MANUAL", [`Set manually by ${manual.by}`], manual.since);
  }
  if (manual) manual = null;
  return policyFor(autoLevel, "AUTO", autoReasons, autoSince);
}

/** Admin override. `level: null` clears it (back to automatic). */
export function setManualSafeMode(level: SafeModeLevel | null, by: string, minutes?: number, now = Date.now()): SafeModePolicy {
  manual = level === null ? null : { level, by, since: now, until: minutes ? now + minutes * 60_000 : null };
  logger.warn({ level, by, minutes }, "Safe mode manually set");
  return getSafeModePolicy(now);
}

/** Test hook. */
export function resetSafeMode(): void {
  autoLevel = "NORMAL";
  autoReasons = [];
  autoSince = Date.now();
  lowerTargetSince = null;
  manual = null;
}
