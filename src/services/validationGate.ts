import { env } from "../config/env.js";
import { tradingStatus, type EvidenceSummary, type EvidenceType, type TradingStatus } from "./validationLifecycle.js";

/**
 * V2.3 VAL-02 / VAL-04: the central validation engine (validationLifecycle.tradingStatus) on every live recommendation
 * path - options radar opportunities, futures radar setups, auto-pilot entries (radar buys and paper experiments) and
 * the radar's BUY signals. Each path maps the evidence it has onto the lifecycle and attaches the result.
 *
 * VALIDATION_GATE (rollback-safe):
 *   LABEL (default) - every recommendation carries its trading status and an explicit "not validated" note; statuses
 *                     and auto-pilot paper entries are otherwise unchanged.
 *   ENFORCE         - only an actionable status (VALIDATED + APPROVED for this exact version) may be READY or be
 *                     entered automatically; everything else is held at WATCH / NO TRADE with STRATEGY_NOT_VALIDATED.
 *                     Today no strategy is actionable, so ENFORCE stops every READY and every auto-pilot entry - an
 *                     owner decision, which is why it is not the default.
 *   TODAY           - owner decision 2026-12-15: past evidence does not hold a setup; it may be READY only while it is in
 *                     profit after charges TODAY (todayGate.ts). Evidence is still labelled. Not validation. Paper
 *                     auto-pilot buys these Ready options too (owner, 2026-12-23); BUY messages stay as strict as ENFORCE.
 *   OFF             - no labels (pre-V2.3 behaviour).
 */
export type ValidationGateMode = "OFF" | "LABEL" | "TODAY" | "ENFORCE";

/**
 * V2.4 default ENFORCE. An unreadable value fails safe to ENFORCE (never silently to a looser mode); only the exact
 * strings LABEL / TODAY / OFF loosen it.
 */
export function validationGateMode(): ValidationGateMode {
  const m = String(env.validation.gateMode ?? "").trim().toUpperCase();
  return m === "LABEL" || m === "TODAY" || m === "OFF" ? m : "ENFORCE";
}

/**
 * V2.4 usage matrix - who may act on an unvalidated strategy:
 *   RESEARCH (internal), SHADOW_PAPER          -> always allowed (never user-facing)
 *   EXPERIMENTAL_PAPER (auto-pilot experiments) -> allowed under ENFORCE only with VALIDATION_EXPERIMENT_PAPER=true;
 *                                                 paper, 1 lot, labelled, never a recommendation or an alert
 *   ACTIONABLE (READY, BUY alerts, radar buys)  -> requires an actionable status under ENFORCE
 *   REAL_MONEY                                  -> always refused (real-money automated trading is disabled)
 */
export type ValidationUsage = "RESEARCH" | "SHADOW_PAPER" | "EXPERIMENTAL_PAPER" | "ACTIONABLE" | "REAL_MONEY";

export function usageAllowed(v: Pick<RecommendationValidation, "actionable">, usage: ValidationUsage, mode: ValidationGateMode = validationGateMode()): boolean {
  if (usage === "REAL_MONEY") return false;
  if (usage === "RESEARCH" || usage === "SHADOW_PAPER") return true;
  if ((mode !== "ENFORCE" && mode !== "TODAY") || v.actionable) return true;
  return usage === "EXPERIMENTAL_PAPER" && env.validation.experimentPaper;
}

export interface RecommendationValidation {
  tradingStatus: TradingStatus;
  actionable: boolean;
  evidenceType: EvidenceType | null;
  reasons: string[];
  /** One plain line for the UI. */
  label: string;
}

const LABELS: Record<TradingStatus, string> = {
  RESEARCH_ONLY: "Research only - not validated",
  PRELIMINARY: "Preliminary evidence (model prices) - not validated",
  BACKTEST_PASSED: "Backtest passed - forward paper evidence pending",
  PAPER_TESTING: "Paper testing - not validated",
  VALIDATED: "Validated - awaiting administrator approval",
  APPROVED: "Validated and approved",
  INSUFFICIENT_DATA: "Insufficient data - not validated",
  FAILED: "Failed validation",
  SUSPENDED: "Suspended",
  DISABLED: "Disabled",
  EVIDENCE_EXPIRED: "Evidence expired - rerun required",
};

const result = (status: { status: TradingStatus; reasons: string[]; actionable: boolean }, evidenceType: EvidenceType | null): RecommendationValidation =>
  ({ tradingStatus: status.status, actionable: status.actionable, evidenceType, reasons: status.reasons, label: LABELS[status.status] });

/**
 * Options strategy (StrategyVerdict per scope x horizon): walk-forward backtests on Black-Scholes premiums, i.e.
 * THEORETICAL_OPTION_PRICE evidence - EDGE can reach PRELIMINARY, never VALIDATED.
 */
export function optionsValidation(input: {
  strategy: string;
  verdict: { verdict: string; trades: number; testedAt: Date } | null;
  now: number;
  /** Options v2 (OPTIONS_STRATEGY_POLICY=ENFORCE): research-only reason, or null/absent. */
  researchOnly?: string | null;
  /** Options v2 (OPTIONS_EVIDENCE_SOURCE=REAL_CONFIRMED): real option-price backtest evidence (estimated execution). */
  real?: { classification: string; trades: number; netPnl: number; profitFactor: number | null; evidenceTo: Date; computedAt: Date } | null;
}): RecommendationValidation {
  if (input.researchOnly) return result({ status: "RESEARCH_ONLY", reasons: [input.researchOnly], actionable: false }, input.real ? "ACTUAL_CONTRACT_PRICE" : null);
  const realEvidence: EvidenceSummary[] = input.real
    ? [{ evidenceType: "ACTUAL_CONTRACT_PRICE", trades: input.real.trades, netPnl: input.real.netPnl, profitFactor: input.real.profitFactor, outOfSample: true, passed: input.real.classification === "PRELIMINARY" || input.real.classification === "VALIDATED", asOf: input.real.evidenceTo.getTime(), computedAt: input.real.computedAt.getTime() }]
    : [];
  if (!input.verdict) return result(tradingStatus({ dimension: dim(input.strategy, "v1"), evidence: realEvidence, now: input.now }), realEvidence.length ? "ACTUAL_CONTRACT_PRICE" : null);
  const v = input.verdict;
  const evidence: EvidenceSummary = { evidenceType: "THEORETICAL_OPTION_PRICE", trades: v.trades, netPnl: 0, profitFactor: null, outOfSample: true, passed: v.verdict === "EDGE", asOf: v.testedAt.getTime(), computedAt: v.testedAt.getTime() };
  if (realEvidence.length) return result(tradingStatus({ dimension: dim(input.strategy, "v1"), evidence: [evidence, ...realEvidence], now: input.now }), "ACTUAL_CONTRACT_PRICE");
  const status = tradingStatus({ dimension: dim(input.strategy, "v1"), evidence: [evidence], now: input.now });
  if (v.verdict === "NO_EDGE" && status.status !== "EVIDENCE_EXPIRED") return result({ status: "FAILED", reasons: [`walk-forward verdict NO_EDGE (${v.trades} trades, model prices)`], actionable: false }, "THEORETICAL_OPTION_PRICE");
  return result(status, "THEORETICAL_OPTION_PRICE");
}

/**
 * Futures setup: the futures lifecycle (calculations/lifecycle.ts) rests on signal replays of the continuous / spot
 * series (SPOT_PROXY) - proxies are research evidence, so even a futures "ACTIVE" maps to PRELIMINARY until actual
 * contract-price evidence exists.
 */
export function futuresValidation(input: { strategyId: string; version: number | null; lifecycle: string | null; verdict: string | null; passed: boolean; trades: number | null; finishedAt: number | null; now: number }): RecommendationValidation {
  if (input.lifecycle === "SUSPENDED") return result(tradingStatus({ dimension: dim(input.strategyId, `v${input.version ?? 1}`), evidence: [], suspended: true, now: input.now }), "SPOT_PROXY");
  if (input.lifecycle === "FAILED" || input.verdict === "FAILED") return result({ status: "FAILED", reasons: ["futures signal replay failed"], actionable: false }, "SPOT_PROXY");
  const evidence: EvidenceSummary[] = input.finishedAt === null ? [] : [{ evidenceType: "SPOT_PROXY", trades: input.trades ?? 0, netPnl: 0, profitFactor: null, outOfSample: true, passed: input.passed, asOf: input.finishedAt, computedAt: input.finishedAt }];
  return result(tradingStatus({ dimension: dim(input.strategyId, `v${input.version ?? 1}`), evidence, now: input.now }), evidence.length ? "SPOT_PROXY" : null);
}

/**
 * Auto-pilot paper experiments (MIDDAY_MOMENTUM, GAP_FADE, INDICATOR): their backtests are on model premiums and did
 * not pass the AP walk-forward gate (storage/momentum-v2), so they are RESEARCH_ONLY / PAPER_TESTING at most; a
 * circuit-breaker lifecycle outside ACTIVE / DEGRADED is SUSPENDED.
 */
export function experimentValidation(input: { source: string; lifecycleState: string | null; now: number }): RecommendationValidation {
  const suspended = input.lifecycleState !== null && input.lifecycleState !== "ACTIVE" && input.lifecycleState !== "DEGRADED";
  const status = tradingStatus({ dimension: dim(input.source, "v1"), evidence: [], suspended, now: input.now });
  return result(suspended ? status : { status: "RESEARCH_ONLY", reasons: ["paper experiment - model-price backtest did not pass the walk-forward gate; forward paper evidence is being collected"], actionable: false }, "THEORETICAL_OPTION_PRICE");
}

/** The hold reason this validation imposes in the current mode, or null (LABEL / OFF never hold; TODAY holds in todayGate). */
export function validationHold(v: RecommendationValidation, mode: ValidationGateMode = validationGateMode()): string | null {
  if (mode !== "ENFORCE" || v.actionable) return null;
  return `STRATEGY_NOT_VALIDATED: ${v.label}${v.reasons.length ? ` (${v.reasons[0]})` : ""}`;
}

/** What to attach to a recommendation in the current mode (null when OFF). */
export function validationLabel(v: RecommendationValidation, mode: ValidationGateMode = validationGateMode()): RecommendationValidation | null {
  return mode === "OFF" ? null : v;
}

function dim(strategyId: string, version: string) {
  return { strategyId, strategyVersion: version, side: "BUY" as const, style: "INTRADAY" as const, instrumentGroup: "ALL", regime: "ALL" };
}
