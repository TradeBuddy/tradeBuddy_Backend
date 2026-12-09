/**
 * Profit protection for a long option position (Rulebook V2, rule AP-03; added 2026-12-09). Pure.
 *
 * The audit found two trailing rules that measured "give-back" on the WHOLE premium rather than on the profit:
 *   - V1 midday momentum (autoPilot.service middayMomentumExit): armed at +20%, exits when the premium falls 25% from
 *     its best  ->  floor = 0.75 x 1.20 x entry = 0.90 x entry, i.e. "lock the gain" fired at a 10% LOSS.
 *   - Momentum V2 tiered trailing (momentumV2/exits raiseFloor): floor = peak x (1 - giveback), e.g. +15% / 30%
 *     -> 0.805 x entry (below entry; only the separate break-even floor kept it from being a loss).
 *
 * This rule protects a share of the PROFIT instead, net of round-trip charges:
 *   costPerUnit       = round-trip charges / quantity
 *   breakEven         = entry + costPerUnit
 *   profitEarned      = highest executable exit price (the bid) - breakEven
 *   floor             = breakEven + profitEarned x retention         (only once profitEarned > 0 and the arm is met)
 *   floor_t           = max(floor_{t-1}, floor)                       (never moves backwards)
 * An exit at the floor therefore always books at least `retention` of the net profit seen at the best price
 * (before slippage on the exit itself).
 */

export interface ProfitRetentionInput {
  /** Actual fill price per unit. */
  entry: number;
  /** Highest executable exit price (bid) seen since entry. */
  peak: number;
  /** Share of the net profit kept, 0..1 (research candidates 0.40, 0.50, 0.60, 0.65, 0.75). */
  retention: number;
  /** Round-trip charges per unit; 0 when unknown (then break-even is the entry). */
  costPerUnit?: number;
  /** Only arm once the best price is at least this gain over the entry (fraction, e.g. 0.10). Default: any net profit. */
  armAtGain?: number;
  /** The floor already in force; the result is never below it. */
  previousFloor?: number | null;
}

/** The protective exit floor, or `previousFloor` (null when none) while the rule is not armed. */
export function profitRetentionFloor(input: ProfitRetentionInput): number | null {
  const { entry, peak, retention } = input;
  const previous = input.previousFloor ?? null;
  if (!(entry > 0) || !Number.isFinite(peak) || !(retention >= 0 && retention <= 1)) return previous;
  const breakEven = entry + Math.max(0, input.costPerUnit ?? 0);
  const profitEarned = peak - breakEven;
  // 1e-9: a best of exactly the arm gain (e.g. 1.2 / 1 - 1 = 0.19999...) counts as reached.
  const armed = profitEarned > 0 && peak / entry - 1 >= (input.armAtGain ?? 0) - 1e-9;
  if (!armed) return previous;
  const floor = breakEven + profitEarned * retention;
  return previous === null ? floor : Math.max(previous, floor);
}

/**
 * The same rule expressed in "gain as a share of the premium paid" units, for callers that track gains that way
 * (V1 midday momentum: gain = gross P&L / premium paid). Exit when gain <= the returned floor. Null = not armed.
 */
export function profitRetentionGainFloor(peakGain: number, retention: number, costGain = 0, armAtGain = 0): number | null {
  const floor = profitRetentionFloor({ entry: 1, peak: 1 + peakGain, retention, costPerUnit: costGain, armAtGain });
  return floor === null ? null : floor - 1;
}

/** The legacy premium-based give-back floor (kept so experiments can compare against it). floor = peak x (1 - giveback). */
export function premiumGivebackFloor(peak: number, giveback: number): number {
  return peak * (1 - giveback);
}

/**
 * V2.3 AP-05: direction-aware net-profit retention trailing floor.
 *
 *   LONG  (value with the best executable BID):
 *     breakEven = entry + fixedCostPerUnit + exitCostRate x peak
 *     peakNet   = peak - breakEven                               (activate only when peakNet / entry >= armAtNetGain > 0)
 *     floor     = breakEven + peakNet x retention, rounded UP to the tick (never protects less than promised)
 *   SHORT (value with the best executable ASK; `peak` = the LOWEST ask seen):
 *     breakEven = entry - fixedCostPerUnit - exitCostRate x peak
 *     peakNet   = breakEven - peak
 *     floor     = breakEven - peakNet x retention, rounded DOWN to the tick (a buy-to-close trigger)
 *   trailing  = LONG: max(previous, floor); SHORT: min(previous, floor) - it never loosens.
 *
 * The floor is a STOP TRIGGER, not a guaranteed fill: a gap or a thin book can fill beyond it. Partial exits: pass the
 * remaining position's own entry/costs; the rule is per unit, so quantity does not change the floor.
 */
export interface NetRetentionInput {
  side: "LONG" | "SHORT";
  entry: number;
  /** LONG: highest executable bid since entry. SHORT: lowest executable ask since entry. */
  peak: number;
  retention: number;
  fixedCostPerUnit?: number;
  /** Exit-side costs that scale with the exit price (e.g. STT / exchange fees on the sale), as a fraction. */
  exitCostRate?: number;
  /** Required net profit before arming, as a fraction of entry (default: any positive net profit). */
  armAtNetGain?: number;
  tickSize?: number;
  previousFloor?: number | null;
}

export function netProfitRetentionFloor(input: NetRetentionInput): { floor: number | null; armed: boolean; breakEven: number | null; peakNetPerUnit: number | null } {
  const previous = input.previousFloor ?? null;
  const { side, entry, peak, retention } = input;
  if (!(entry > 0) || !(peak > 0) || !Number.isFinite(peak) || !(retention >= 0 && retention <= 1)) return { floor: previous, armed: false, breakEven: null, peakNetPerUnit: null };
  const fixed = Math.max(0, input.fixedCostPerUnit ?? 0);
  const variable = Math.max(0, input.exitCostRate ?? 0) * peak;
  const d = side === "LONG" ? 1 : -1;
  const breakEven = entry + d * (fixed + variable);
  const peakNet = d * (peak - breakEven);
  const armed = peakNet > 0 && peakNet / entry >= (input.armAtNetGain ?? 0) - 1e-12;
  if (!armed) return { floor: previous, armed: false, breakEven, peakNetPerUnit: peakNet };
  let floor = breakEven + d * peakNet * retention;
  const tick = input.tickSize ?? 0;
  if (tick > 0) {
    const n = floor / tick;
    floor = (side === "LONG" ? Math.ceil(n - 1e-9) : Math.floor(n + 1e-9)) * tick;
    floor = Math.round(floor * 1e8) / 1e8;
  }
  if (previous !== null) floor = side === "LONG" ? Math.max(previous, floor) : Math.min(previous, floor);
  return { floor, armed: true, breakEven, peakNetPerUnit: peakNet };
}

/** Should the position exit now? LONG: bid <= floor. SHORT: ask >= floor. A missing executable price never triggers. */
export function retentionExitTriggered(side: "LONG" | "SHORT", floor: number | null, executable: number | null): boolean {
  if (floor === null || executable === null || !(executable > 0)) return false;
  return side === "LONG" ? executable <= floor : executable >= floor;
}
