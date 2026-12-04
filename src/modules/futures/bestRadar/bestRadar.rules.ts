import type { FuturesPrediction } from "../types/radar.types.js";
import type { Profile } from "../strategies/types.js";

/**
 * Shadow Best Radar - the frozen best rules applied to one live radar prediction (pure, server-side only).
 *
 * The rule set mirrors research/futures/best-rules-preregistration-2026-12-01.json and the V5 / best-rules rulebook
 * (research/Futures_Radar_Best_Rules.pdf). It is a RESEARCH view: it never produces READY, never changes the live
 * radar's output, and never issues a signal. Live futures recommendations stay behind the evidence gate.
 *
 * Pipeline (in this order; the first blocking step decides the status, later caps can only lower it):
 *   1. data          DATA UNAVAILABLE when the live radar has no usable data
 *   2. engine        the live engine's AVOID / NO TRADE stand (rejection filters are kept exactly - rulebook E3)
 *   3. permissions   switched-off strategies are removed before anything else (FUT-13 all styles, FUT-02 Intraday)
 *   4. opportunity   primary = the engine's candidate strategy when permitted, else the first permitted one;
 *                    supporting = the other permitted strategies on the same side; conflicting = permitted opposite side
 *   5. BR-T1         Intraday: no new entries at or after 14:30 IST -> NO TRADE
 *   6. BR-R1         Intraday: volatility compression -> WATCH at most
 *   7. BR-A1         Intraday: no supporting strategy -> WATCH at most
 *   8. conflict      a conflicting strategy -> WATCH at most
 *   9. style         Positional and SELL setups are research only -> WATCH at most
 *  10. session       outside the session / previous-session data -> WATCH at most
 *  11. validation    never READY in the shadow view (no cohort has passed validation; the new rules are in forward test)
 *  12. capital       with the user's capital: one lot's net loss at the stop above 0.25% -> INSUFFICIENT CAPITAL
 *
 * Difference from the research measurement: research counted strategies that each produced a signal within the
 * opportunity's validity window; live, agreement is read from the strategies whose conditions pass at the same scan.
 */

export const BEST_RULES = Object.freeze({
  rulesetId: "futures-best-rules-preregistration-2026-12-01",
  frozenFrom: "2026-12-02T00:00:00+05:30",
  offStrategies: Object.freeze([
    { strategyId: "FUT-13", profiles: ["INTRADAY", "SWING", "POSITIONAL"] as Profile[] },
    { strategyId: "FUT-02", profiles: ["INTRADAY"] as Profile[] },
  ]),
  intradayLastEntryMinuteIst: 14 * 60 + 30,
  riskPerTradeFraction: 0.0025,
  researchOnlyProfiles: Object.freeze(["POSITIONAL"] as Profile[]),
  researchOnlySides: Object.freeze(["SELL"] as const),
});

export type BestStatus = "WATCH" | "EMERGING" | "AVOID" | "NO TRADE" | "DATA UNAVAILABLE" | "INSUFFICIENT CAPITAL";
export type CheckResult = "PASS" | "FAIL" | "NOT_APPLICABLE";

export interface BestRadarCheck {
  id: "DATA" | "ENGINE" | "PERMISSIONS" | "BR-T1" | "BR-R1" | "BR-A1" | "CONFLICT" | "STYLE" | "SESSION" | "VALIDATION" | "CAPITAL";
  result: CheckResult;
  note: string;
}

export interface BestRadarRow {
  instrument: string;
  contract: string;
  profile: Profile;
  direction: "BUY" | "SELL" | "NEUTRAL";
  liveStatus: string;
  bestStatus: BestStatus;
  /** Passed every best rule: the strongest the shadow view can say - still WATCH, never READY or tradable. */
  candidate: boolean;
  primaryStrategy: string | null;
  supportingStrategies: string[];
  conflictingStrategies: string[];
  switchedOffStrategies: string[];
  volatilityRegime: string;
  directionalRegime: string;
  setupScore: number;
  reasons: string[];
  checks: BestRadarCheck[];
  plan: { entryMin: number | null; entryMax: number | null; stopLoss: number | null; targets: number[]; lotSize: number; netLossAtStopPerLot: number | null };
}

const RANK: Record<BestStatus, number> = { "DATA UNAVAILABLE": 0, "NO TRADE": 1, AVOID: 2, "INSUFFICIENT CAPITAL": 3, EMERGING: 4, WATCH: 5 };
const lower = (a: BestStatus, b: BestStatus): BestStatus => (RANK[b] < RANK[a] ? b : a);
const BAD_DATA = new Set(["STALE", "INCOMPLETE", "FEED_DISCONNECTED", "INSUFFICIENT_HISTORY", "UNAVAILABLE"]);

export const isSwitchedOff = (strategyId: string, profile: Profile): boolean =>
  BEST_RULES.offStrategies.some((o) => o.strategyId === strategyId && o.profiles.includes(profile));

/** Minutes since midnight IST. */
export const istMinuteOf = (now: number): number => {
  const d = new Date(now + 19_800_000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};

export function evaluateBestRadar(p: FuturesPrediction, opts: { now: number; capital?: number | null }): BestRadarRow {
  const checks: BestRadarCheck[] = [];
  const reasons: string[] = [];
  const check = (id: BestRadarCheck["id"], result: CheckResult, note: string) => {
    checks.push({ id, result, note });
    if (result === "FAIL") reasons.push(note);
  };
  const c = p.classification;
  const side = c.direction;
  const live = c.status;

  // 1-2. data and the live engine's own stand
  let status: BestStatus;
  if (live === "DATA_UNAVAILABLE" || (p.dataStatus && BAD_DATA.has(p.dataStatus))) {
    status = "DATA UNAVAILABLE";
    check("DATA", "FAIL", `Data unavailable (${p.dataStatus ?? live}) - nothing is inferred`);
  } else {
    check("DATA", "PASS", `Data ${p.dataStatus ?? "OK"}`);
    status = live === "AVOID" ? "AVOID" : live === "NO_TRADE" || side === "NEUTRAL" ? "NO TRADE" : live === "EMERGING" ? "EMERGING" : "WATCH";
    if (live === "AVOID") check("ENGINE", "FAIL", "Live engine rejected the setup (AVOID) - rejection filters are kept unchanged");
    else if (status === "NO TRADE") check("ENGINE", "FAIL", "Live engine: no setup (NO TRADE)");
    else check("ENGINE", "PASS", `Live engine: ${live}`);
  }

  // 3-4. permissions and the opportunity's strategies
  const opposite = side === "BUY" ? "SELL" : side === "SELL" ? "BUY" : null;
  const sameSide = side === "NEUTRAL" ? [] : p.strategies.filter((s) => s.eligible && s.side === side).map((s) => s.id);
  const switchedOff = [...new Set(sameSide.filter((id) => isSwitchedOff(id, p.profile)))];
  const permitted = [...new Set(sameSide.filter((id) => !isSwitchedOff(id, p.profile)))];
  const candidateId = c.candidateStrategyId;
  const primary = candidateId && permitted.includes(candidateId) ? candidateId : permitted[0] ?? null;
  const supporting = permitted.filter((id) => id !== primary);
  const conflicting = opposite ? [...new Set(p.strategies.filter((s) => s.eligible && s.side === opposite && !isSwitchedOff(s.id, p.profile)).map((s) => s.id))] : [];
  const actionable = status === "WATCH" || status === "EMERGING";
  if (!actionable) check("PERMISSIONS", "NOT_APPLICABLE", "No setup to check");
  else if (!primary) {
    status = "NO TRADE";
    check("PERMISSIONS", "FAIL", switchedOff.length ? `Only switched-off strategies fired (${switchedOff.join(", ")})` : "No permitted strategy's conditions pass on this side");
  } else check("PERMISSIONS", "PASS", switchedOff.length ? `Primary ${primary}; switched-off ignored: ${switchedOff.join(", ")}` : `Primary ${primary}`);

  const open = status === "WATCH" || status === "EMERGING";
  const intraday = p.profile === "INTRADAY";
  // 5. BR-T1
  if (!open || !intraday) check("BR-T1", "NOT_APPLICABLE", intraday ? "No setup" : "Intraday only");
  else if (istMinuteOf(opts.now) >= BEST_RULES.intradayLastEntryMinuteIst) { status = "NO TRADE"; check("BR-T1", "FAIL", "BR-T1: no new Intraday entries at or after 14:30 IST"); }
  else check("BR-T1", "PASS", "Before 14:30 IST");
  // 6. BR-R1
  const vol = p.marketRegime?.volatility ?? "UNKNOWN";
  if (!open || !intraday || status === "NO TRADE") check("BR-R1", "NOT_APPLICABLE", intraday ? "No setup" : "Intraday only");
  else if (vol === "VOLATILITY_COMPRESSION") { status = lower(status, "WATCH"); check("BR-R1", "FAIL", "BR-R1: volatility compression - WATCH at most"); }
  else check("BR-R1", "PASS", `Volatility ${vol}`);
  // 7. BR-A1
  if (!open || !intraday || status === "NO TRADE") check("BR-A1", "NOT_APPLICABLE", intraday ? "No setup" : "Intraday only");
  else if (!supporting.length) { status = lower(status, "WATCH"); check("BR-A1", "FAIL", "BR-A1: single strategy (no supporting strategy) - WATCH at most"); }
  else check("BR-A1", "PASS", `${supporting.length} supporting: ${supporting.join(", ")}`);
  // 8. conflict
  if (!open || status === "NO TRADE") check("CONFLICT", "NOT_APPLICABLE", "No setup");
  else if (conflicting.length) { status = lower(status, "WATCH"); check("CONFLICT", "FAIL", `Conflicting ${opposite} strategies: ${conflicting.join(", ")} - WATCH at most`); }
  else check("CONFLICT", "PASS", "No opposite-side strategy");
  // 9. style
  const researchStyle = BEST_RULES.researchOnlyProfiles.includes(p.profile) || (BEST_RULES.researchOnlySides as readonly string[]).includes(side);
  if (!open || status === "NO TRADE") check("STYLE", "NOT_APPLICABLE", "No setup");
  else if (researchStyle) { status = lower(status, "WATCH"); check("STYLE", "FAIL", `${p.profile === "POSITIONAL" ? "Positional" : "SELL"} setups are research only - WATCH at most`); }
  else check("STYLE", "PASS", `${p.profile} ${side}`);
  // 10. session
  if (!open || status === "NO TRADE") check("SESSION", "NOT_APPLICABLE", "No setup");
  else if (p.basedOnPreviousSession || p.session?.tradable === false) { status = lower(status, "WATCH"); check("SESSION", "FAIL", "Market closed / previous-session data - WATCH at most"); }
  else check("SESSION", "PASS", "Session open");
  // 11. validation - never READY in the shadow view
  check("VALIDATION", open && status !== "NO TRADE" ? "FAIL" : "NOT_APPLICABLE",
    "Not validated: no cohort has passed the validation gate and the best rules are in forward test - never READY");
  // 12. capital
  const lossPerLot = p.scenarioPerLot ? Math.abs(p.scenarioPerLot.netLossAtStop) : p.plannedRisk;
  if (opts.capital == null || !open || status === "NO TRADE") check("CAPITAL", "NOT_APPLICABLE", opts.capital == null ? "No capital given" : "No setup");
  else if (lossPerLot == null) check("CAPITAL", "NOT_APPLICABLE", "Risk per lot unavailable");
  else if (lossPerLot > opts.capital * BEST_RULES.riskPerTradeFraction) {
    status = "INSUFFICIENT CAPITAL";
    check("CAPITAL", "FAIL", `One lot risks Rs ${Math.round(lossPerLot).toLocaleString("en-IN")} > 0.25% of capital (needs Rs ${Math.round(lossPerLot / BEST_RULES.riskPerTradeFraction).toLocaleString("en-IN")}) - never rounded up to a lot`);
  } else check("CAPITAL", "PASS", "One lot within 0.25% risk");

  const ruleFails = checks.filter((x) => x.result === "FAIL" && x.id !== "VALIDATION").length;
  const candidate = status === "WATCH" && ruleFails === 0 && (live === "READY" || (live === "WATCH" && c.research === true));
  return {
    instrument: p.instrument, contract: p.contract, profile: p.profile, direction: side, liveStatus: live, bestStatus: status, candidate,
    primaryStrategy: primary, supportingStrategies: supporting, conflictingStrategies: conflicting, switchedOffStrategies: switchedOff,
    volatilityRegime: vol, directionalRegime: p.marketRegime?.directional ?? "UNKNOWN", setupScore: c.setupScore, reasons, checks,
    plan: { entryMin: p.entryRange.minimum, entryMax: p.entryRange.maximum, stopLoss: p.stopLoss, targets: p.targets.map((t) => t.level), lotSize: p.lotSize, netLossAtStopPerLot: lossPerLot ?? null },
  };
}
