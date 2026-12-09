import { checkQuote } from "./dataQuality.js";

/**
 * READY qualification policy V2 (Rulebook V2 sections 7, 14 and 18; added 2026-12-09). Pure; wired into live radar
 * quote checks, auto-pilot execution freshness, and futures scoring coverage caps.
 *
 *  - A high score alone never makes READY: every one of the 15 mandatory conditions must pass.
 *  - Data coverage caps the status: < 60% DATA_UNAVAILABLE, 60-79% EMERGING at most, 80-89% WATCH at most, >= 90%
 *    eligible for READY - and a missing MANDATORY input blocks regardless of total coverage.
 *  - BUY and SELL are judged with their own coverage; one side's data never qualifies the other.
 *  - No stability / grace logic can keep READY once a safety condition fails (the caller must not carry a READY
 *    across a failed scan; see the audit note on radar.service MISSING_SCAN_GRACE_MS).
 *  - A manual trader's open position has its own lifecycle (positionStatus) and is never replaced by the radar's
 *    latest recommendation.
 */

export type OpportunityStatus = "READY" | "WATCH" | "EMERGING" | "AVOID" | "NO_TRADE" | "ENTRY_EXPIRED" | "DATA_UNAVAILABLE";

const RANK: Record<"DATA_UNAVAILABLE" | "EMERGING" | "WATCH" | "READY", number> = { DATA_UNAVAILABLE: 0, EMERGING: 1, WATCH: 2, READY: 3 };

/** The highest status data coverage allows (percent of the strategy's inputs present for THIS side). */
export function maxStatusForCoverage(coveragePct: number, mandatoryMissing: string[] = []): "DATA_UNAVAILABLE" | "EMERGING" | "WATCH" | "READY" {
  if (mandatoryMissing.length || !(coveragePct >= 60)) return "DATA_UNAVAILABLE";
  if (coveragePct < 80) return "EMERGING";
  if (coveragePct < 90) return "WATCH";
  return "READY";
}

/** The 15 mandatory READY conditions, in the order they are reported. */
export const READY_CONDITIONS = [
  "DATA_COMPLETE_AND_FRESH", "REGIME_SUITABLE", "ENTRY_CONDITIONS_MET", "DIRECTION_SUPPORTED", "ENTRY_NOT_OUTDATED",
  "LIQUIDITY_OK", "EXECUTABLE_PRICE", "REWARD_RISK_AT_EXIT_POLICY", "CAPITAL_SUFFICIENT", "PORTFOLIO_EXPOSURE_OK",
  "EVENT_AND_EXPIRY_OK", "HISTORICAL_VALIDATION_PASSED", "FORWARD_PAPER_PASSED", "STRATEGY_VERSION_APPROVED", "KILL_SWITCH_INACTIVE",
] as const;
export type ReadyCondition = (typeof READY_CONDITIONS)[number];

/** Conditions whose failure means "do not trade this" (AVOID) rather than "not yet" (WATCH). */
const AVOID_ON: ReadonlySet<ReadyCondition> = new Set(["REGIME_SUITABLE", "LIQUIDITY_OK", "CAPITAL_SUFFICIENT", "EVENT_AND_EXPIRY_OK", "KILL_SWITCH_INACTIVE"]);

export function qualifyOpportunity(input: {
  conditions: Partial<Record<ReadyCondition, boolean>>;
  coveragePct: number;
  mandatoryMissing?: string[];
  /** Was READY earlier, but the entry window / price has passed for NEW traders. */
  entryExpired?: boolean;
  /** No validated strategy suits the market right now. */
  noValidatedStrategy?: boolean;
}): { status: OpportunityStatus; failed: ReadyCondition[]; reasons: string[] } {
  const cap = maxStatusForCoverage(input.coveragePct, input.mandatoryMissing);
  if (cap === "DATA_UNAVAILABLE") return { status: "DATA_UNAVAILABLE", failed: ["DATA_COMPLETE_AND_FRESH"], reasons: [input.mandatoryMissing?.length ? `mandatory input missing: ${input.mandatoryMissing.join(", ")}` : `data coverage ${input.coveragePct}% (< 60%)`] };
  if (input.noValidatedStrategy) return { status: "NO_TRADE", failed: [], reasons: ["no validated strategy suits the current market - NO TRADE"] };
  // A condition that was not evaluated counts as failed: READY needs positive evidence for all 15.
  const failed = READY_CONDITIONS.filter((c) => input.conditions[c] !== true);
  if (input.entryExpired) return { status: "ENTRY_EXPIRED", failed, reasons: ["entry expired for new traders - do not enter"] };
  if (failed.some((c) => AVOID_ON.has(c))) return { status: "AVOID", failed, reasons: failed.map((c) => `${c} failed`) };
  const wanted = failed.length === 0 ? "READY" : failed.length <= 3 ? "WATCH" : "EMERGING";
  const status = RANK[wanted] <= RANK[cap] ? wanted : cap;
  const reasons = failed.map((c) => `${c} not met`);
  if (status !== wanted) reasons.unshift(`data coverage ${input.coveragePct}% caps the status at ${cap}`);
  return { status, failed, reasons };
}

export type PositionStatus =
  | "POSITION_OPEN" | "NORMAL_FLUCTUATION" | "HOLD" | "MOMENTUM_WEAKENING" | "RISK_INCREASING" | "BREAK_EVEN_PROTECTION"
  | "PROFIT_PROTECTION_ACTIVE" | "PARTIAL_EXIT" | "EXIT_NOW" | "STOP_LOSS_HIT" | "TARGET_HIT" | "POSITION_CLOSED"
  | "EXIT_REQUIRED" | "TIME_EXIT" | "PROFIT_EXIT" | "DATA_UNAVAILABLE";

/**
 * V2.3 MON-04 planned-risk consumption.
 *   initialPlannedRisk = |entry - originalStop| x qty + estimatedCosts
 *   currentAdverseLoss = max(0, -(current net unrealised P&L))
 *   riskConsumedPct    = currentAdverseLoss / initialPlannedRisk x 100      (may exceed 100 - gaps, slippage)
 * Partial exits: pass the remaining quantity and the realised result separately (`realisedNet`), which counts toward
 * the loss. Multi-leg: pass the structure's own net P&L and planned risk via `override`.
 */
export function riskConsumption(p: {
  side: "LONG" | "SHORT"; entry: number; originalStop: number; qty: number; exitPrice: number | null;
  estimatedCosts?: number; realisedNet?: number; override?: { plannedRisk: number; netPnl: number | null };
}): { plannedRisk: number | null; netPnl: number | null; adverseLoss: number | null; consumedPct: number | null; remainingDownside: number | null } {
  const costs = Math.max(0, p.estimatedCosts ?? 0);
  const plannedRisk = p.override ? p.override.plannedRisk : Math.abs(p.entry - p.originalStop) * p.qty + costs;
  if (!(plannedRisk > 0) || !Number.isFinite(plannedRisk)) return { plannedRisk: null, netPnl: null, adverseLoss: null, consumedPct: null, remainingDownside: null };
  const d = p.side === "LONG" ? 1 : -1;
  const netPnl = p.override ? p.override.netPnl : p.exitPrice === null ? null : d * (p.exitPrice - p.entry) * p.qty - costs + (p.realisedNet ?? 0);
  if (netPnl === null) return { plannedRisk, netPnl: null, adverseLoss: null, consumedPct: null, remainingDownside: null };
  const adverseLoss = Math.max(0, -netPnl);
  const round2 = (x: number) => Math.round(x * 100) / 100;
  return { plannedRisk: round2(plannedRisk), netPnl: round2(netPnl), adverseLoss: round2(adverseLoss), consumedPct: round2((adverseLoss / plannedRisk) * 100), remainingDownside: round2(Math.max(0, plannedRisk - adverseLoss)) };
}

/**
 * V2.3 MON-01 reference model of an existing position's status - deterministic precedence:
 *  1 closed (broker-confirmed) > 2 mandatory/emergency exit > 3 stop hit > 4 setup invalidated > 5 time exit >
 *  6 target hit > 7 trailing stop hit > 8 data unavailable > 9 risk increasing > 10 hold.
 * Price-dependent checks (3, 6, 7, 9) are never evaluated on a stale / missing executable price; 1, 2, 4 and 5 do not
 * need a price. Judged on the user's OWN fill and original plan. The live locked-trade monitor
 * (lockedTradeRules.evaluateCore + settleAction) applies the same order and latches EXIT / INVALIDATED. Pure.
 */
export function positionStatus(p: {
  side: "LONG" | "SHORT"; entry: number; qty: number; stop: number; target: number | null; exitPrice: number | null;
  setupValid: boolean; momentumWeakening?: boolean; protectedFloor?: number | null; closed?: boolean;
  mandatoryExit?: string | null; timeExitDue?: boolean; priceFresh?: boolean; estimatedCosts?: number;
}): { status: PositionStatus; pnl: number | null; reason: string; riskConsumedPct: number | null } {
  const rc = riskConsumption({ side: p.side, entry: p.entry, originalStop: p.stop, qty: p.qty, exitPrice: p.priceFresh === false ? null : p.exitPrice, estimatedCosts: p.estimatedCosts });
  const out = (status: PositionStatus, reason: string, pnl: number | null = rc.netPnl) => ({ status, pnl, reason, riskConsumedPct: rc.consumedPct });
  if (p.closed) return out("POSITION_CLOSED", "position closed (broker confirmed)", null);
  if (p.mandatoryExit) return out("EXIT_REQUIRED", p.mandatoryExit);
  const price = p.priceFresh === false ? null : p.exitPrice;
  const d = p.side === "LONG" ? 1 : -1;
  if (price !== null && d * (price - p.stop) <= 0) return out("STOP_LOSS_HIT", `exit price ${price} reached the original stop ${p.stop}`);
  if (!p.setupValid) return out("EXIT_NOW", "the original setup is no longer valid (structure / invalidation broken)");
  if (p.timeExitDue) return out("TIME_EXIT", "maximum holding period reached");
  if (price === null) return out("DATA_UNAVAILABLE", "no fresh executable exit price - price-based checks paused; do not assume a fill, broker-side protection stays in place", null);
  if (p.target !== null && d * (price - p.target) >= 0) return out("TARGET_HIT", `target ${p.target} reached`);
  if (p.protectedFloor != null && d * (price - p.protectedFloor) <= 0) return out("PROFIT_EXIT", `price ${price} fell back to the protected floor ${p.protectedFloor}`);
  if (p.protectedFloor != null && d * (p.protectedFloor - p.entry) >= 0) return out("PROFIT_PROTECTION_ACTIVE", `profit protected at ${p.protectedFloor}`);
  if ((rc.consumedPct ?? 0) >= 75) return out("RISK_INCREASING", `${Math.round(rc.consumedPct!)}% of the planned risk used - the stop is still valid`);
  if (p.momentumWeakening) return out("MOMENTUM_WEAKENING", "momentum is fading - the stop and setup still hold");
  if ((rc.netPnl ?? 0) < 0) return out("HOLD", `HOLD - adverse move within the planned risk range (${Math.round(rc.consumedPct ?? 0)}% of planned risk used); the original stop-loss has not been reached`);
  return out("HOLD", "in profit; original plan unchanged");
}

/** V2.2 s11 initial research limits for quote age by purpose (ms). READY and multi-leg sync are enforced by the radar. */
export const QUOTE_FRESHNESS_MS = { display: 30_000, watch: 15_000, ready: 5_000, autoExecution: 3_000, multiLegSync: 2_000 } as const;

/**
 * READY quote check (wired into radar.service): every option leg needs a bid, an ask and its own quote time no older
 * than `maxAgeMs`; a multi-leg structure also needs its legs' quote times within `syncMs` of each other. A leg with no
 * quote time fails - an unknown age is never treated as fresh. An opportunity with no option legs has nothing to execute.
 */
export function readyQuotesCheck(
  legs: ReadonlyArray<{ optionType?: string; bid?: number | null; ask?: number | null; quoteTimestamp?: string | null }>,
  now: number,
  limits: { maxAgeMs: number; syncMs: number; maxSpreadPct?: number } = { maxAgeMs: QUOTE_FRESHNESS_MS.ready, syncMs: QUOTE_FRESHNESS_MS.multiLegSync }
): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const priced = legs.filter((l) => l.optionType !== "EQ");
  if (!priced.length) return { ok: false, reasons: ["no legs to quote"] };
  const times: number[] = [];
  priced.forEach((leg, i) => {
    const t = leg.quoteTimestamp ? Date.parse(leg.quoteTimestamp) : NaN;
    const dq = checkQuote(
      { bid: leg.bid ?? null, ask: leg.ask ?? null, quotedAt: Number.isFinite(t) ? t : null },
      now,
      { maxAgeMs: limits.maxAgeMs, maxSpreadPct: limits.maxSpreadPct ?? 100 }
    );
    if (dq.some((issue) => issue.code === "MISSING_BID_ASK")) reasons.push(`leg ${i + 1}: no executable bid/ask`);
    else if (dq.some((issue) => issue.code === "CROSSED_BOOK")) reasons.push(`leg ${i + 1}: crossed quote`);
    else if (dq.some((issue) => issue.code === "WIDE_SPREAD")) reasons.push(`leg ${i + 1}: spread exceeds limit`);

    if (!Number.isFinite(t)) { reasons.push(`leg ${i + 1}: quote time unknown`); return; }
    const age = now - t;
    if (age < -5_000) { reasons.push(`leg ${i + 1}: quote timestamp in the future`); return; }
    times.push(t);
    if (!(age <= limits.maxAgeMs)) reasons.push(`leg ${i + 1}: quote ${Math.round(age / 1000)}s old (READY needs <= ${limits.maxAgeMs / 1000}s)`);
  });
  if (times.length > 1) {
    const spread = Math.max(...times) - Math.min(...times);
    if (spread > limits.syncMs) reasons.push(`leg quotes ${Math.round(spread / 100) / 10}s apart (multi-leg READY needs <= ${limits.syncMs / 1000}s)`);
  }
  return { ok: reasons.length === 0, reasons };
}

/** Checks quote freshness against a named V2.2 tier ("display" | "watch" | "ready" | "autoExecution"). */
export function checkQuoteFreshness(
  legs: ReadonlyArray<{ optionType?: string; bid?: number | null; ask?: number | null; quoteTimestamp?: string | null }>,
  now: number,
  tier: "display" | "watch" | "ready" | "autoExecution" = "ready"
): { ok: boolean; reasons: string[] } {
  return readyQuotesCheck(legs, now, { maxAgeMs: QUOTE_FRESHNESS_MS[tier], syncMs: QUOTE_FRESHNESS_MS.multiLegSync });
}
