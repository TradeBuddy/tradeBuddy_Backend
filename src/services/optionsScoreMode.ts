import { env } from "../config/env.js";

/**
 * Which options score drives READY / WATCH (V2.3 OPT-01). LEGACY (default) keeps the production score and cut-offs
 * (80 / 65). NORMALIZED_RESEARCH makes the normalised score (fixed 158-point denominator, penalties after, data-quality
 * scaled - scoring.service normalizedOptionsScore) the gate, with the RESEARCH cut-offs below. Those cut-offs are the
 * normalised-score values that keep the legacy READY / WATCH shares on stored snapshots
 * (scripts/v23ScoreNormalizationStudy.ts) - a research parameter, not validated, so the mode is off by default.
 * Rollback: OPTIONS_SCORE_MODE=LEGACY. Either way both scores and the normalised status are reported on every opportunity.
 */
export type OptionsScoreMode = "LEGACY" | "NORMALIZED_RESEARCH";

export const NORMALIZED_RESEARCH_CUTOFFS = Object.freeze({ ready: 49, watch: 36, classification: "PROPOSED_RESEARCH_PARAMETER" as const });

export function optionsScoreMode(): OptionsScoreMode {
  return env.scoring.optionsScoreMode === "NORMALIZED_RESEARCH" ? "NORMALIZED_RESEARCH" : "LEGACY";
}

/** READY / WATCH cut-offs for the active mode. Safe mode's READY boost applies in both. */
export function statusCutoffs(config: { minConfidenceReady?: number | null; minConfidenceWatch?: number | null } | null | undefined, readyBoost = 0, mode = optionsScoreMode()): { ready: number; watch: number; mode: OptionsScoreMode } {
  if (mode === "NORMALIZED_RESEARCH") return { ready: NORMALIZED_RESEARCH_CUTOFFS.ready + readyBoost, watch: NORMALIZED_RESEARCH_CUTOFFS.watch, mode };
  return { ready: (config?.minConfidenceReady ?? 80) + readyBoost, watch: config?.minConfidenceWatch ?? 65, mode };
}

export function scoreStatus(score: number, ready: number, watch: number): "READY" | "WATCH" | "EMERGING" {
  return score >= ready ? "READY" : score >= watch ? "WATCH" : "EMERGING";
}

/**
 * The scored result with `score` set to the gating score of the mode; `legacyScore` and `normalizedScore` are both kept,
 * plus `normalizedStatus` - the status the normalised score would give at the research cut-offs (comparison only).
 */
export function applyScoreMode<T extends { score: number; normalizedScore: number }>(scored: T, mode = optionsScoreMode()): T & { legacyScore: number; scoreMode: OptionsScoreMode; normalizedStatus: "READY" | "WATCH" | "EMERGING" } {
  return {
    ...scored,
    legacyScore: scored.score,
    score: mode === "NORMALIZED_RESEARCH" ? scored.normalizedScore : scored.score,
    scoreMode: mode,
    normalizedStatus: scoreStatus(scored.normalizedScore, NORMALIZED_RESEARCH_CUTOFFS.ready, NORMALIZED_RESEARCH_CUTOFFS.watch),
  };
}
