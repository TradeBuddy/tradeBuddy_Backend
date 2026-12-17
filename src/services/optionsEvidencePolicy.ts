/**
 * Options engine v2 policy (2026-12-14): which option strategies may be offered, proven and auto-traded, based on the
 * REAL option-price backtest (optionsRealBacktest/v2) instead of Black-Scholes premiums. Pure - the DB rows are passed in.
 *
 * Switches (env.optionsV2, both OFF by default, production unchanged until set):
 *  - OPTIONS_EVIDENCE_SOURCE=REAL_CONFIRMED: a strategy is "proven" (EDGE) only when the modelled verdict is EDGE AND
 *    real-price evidence for the same scope and holding period is PRELIMINARY or VALIDATED. It can only remove
 *    strategies from the proven set, never add one. Holding periods without real evidence (20 days: the 1-minute option
 *    history only covers the last ~7-21 days before each expiry) therefore prove nothing.
 *  - OPTIONS_STRATEGY_POLICY=ENFORCE: the research-only set below is not offered on the radar, not treated as proven and
 *    not auto-traded. The strategies stay in the catalog and in the backtests (not deleted).
 *
 * Real-price evidence is ESTIMATED execution from 1-minute candles (no historical bid/ask): it is never presented as a
 * verified fill, and it is "backtest" evidence - forward paper trades are still required before VALIDATED.
 */

export type EvidenceSource = "MODELLED" | "REAL_CONFIRMED";
export type StrategyPolicy = "OFF" | "ENFORCE";

export const OPTIONS_POLICY_VERSION = "options-v2.0";

/**
 * Research only under ENFORCE: net losers on real option prices after costs in v1 and v2 (storage/options-real-backtest,
 * storage/options-research-v2), or untestable here (no back-month data / naked short risk already restricted).
 */
export const RESEARCH_ONLY_STRATEGIES: ReadonlyMap<string, string> = new Map([
  ["IRON_CONDOR", "lost on real option prices after costs (4 legs: spread and charges exceed the edge)"],
  ["IRON_BUTTERFLY", "lost on real option prices after costs (4 legs)"],
  ["BUTTERFLY", "lost on real option prices after costs (4 legs)"],
  ["PUT_BUTTERFLY", "lost on real option prices after costs (4 legs)"],
  ["LONG_STRADDLE", "lost on real option prices - Black-Scholes overstated its edge"],
  ["LONG_STRANGLE", "lost on real option prices - Black-Scholes overstated its edge"],
  ["CALL_BACKSPREAD", "lost on real option prices - Black-Scholes overstated its edge"],
  ["PUT_BACKSPREAD", "lost on real option prices - Black-Scholes overstated its edge"],
]);

export interface RealEvidenceRow {
  scope: string;
  horizonDays: number;
  strategy: string;
  classification: string;
  trades: number;
  profitFactor: number | null;
  netPnl: number;
  evidenceTo: Date;
  computedAt: Date;
}

/** Classifications that confirm a modelled edge (historical gates passed; VALIDATED also has forward paper trades). */
export const CONFIRMING = new Set(["PRELIMINARY", "VALIDATED"]);

export const parseEvidenceSource = (v: string | undefined): EvidenceSource => (v === "REAL_CONFIRMED" ? "REAL_CONFIRMED" : "MODELLED");
export const parseStrategyPolicy = (v: string | undefined): StrategyPolicy => (v === "ENFORCE" ? "ENFORCE" : "OFF");

const key = (scope: string, horizonDays: number, strategy: string) => `${scope}|${horizonDays}|${strategy}`;

export function indexRealEvidence(rows: RealEvidenceRow[]): Map<string, RealEvidenceRow> {
  return new Map(rows.map((r) => [key(r.scope, r.horizonDays, r.strategy), r]));
}

/** Why a strategy is not allowed under the policy, or null. */
export function policyBlock(strategy: string, policy: StrategyPolicy): string | null {
  if (policy !== "ENFORCE") return null;
  const why = RESEARCH_ONLY_STRATEGIES.get(strategy);
  return why ? `Research only (${OPTIONS_POLICY_VERSION}): ${why}` : null;
}

/**
 * Whether a modelled EDGE survives the evidence source and policy. MODELLED + OFF = unchanged (true). Pure.
 */
export function confirmsEdge(input: { scope: string; horizonDays: number; strategy: string; source: EvidenceSource; policy: StrategyPolicy; real: Map<string, RealEvidenceRow> }): boolean {
  if (policyBlock(input.strategy, input.policy)) return false;
  if (input.source === "MODELLED") return true;
  const row = input.real.get(key(input.scope, input.horizonDays, input.strategy));
  return Boolean(row && CONFIRMING.has(row.classification));
}

/** The real-price evidence row for a strategy at a scope and horizon, if any. */
export function realEvidenceFor(real: Map<string, RealEvidenceRow>, scope: string, horizonDays: number, strategy: string): RealEvidenceRow | null {
  return real.get(key(scope, horizonDays, strategy)) ?? null;
}
