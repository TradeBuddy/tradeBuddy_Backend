import type { PayoffDto, StrategyLegDto, StrategyType } from "../models/strategy.model.js";
import type { OpportunityGradeDto } from "./opportunityGrade.js";
import { expectedValueAtExit, expectedValueAtExpiry, type StressTestDto } from "./payoff.service.js";

/**
 * Opportunity ranking engine (rulebook §56): candidates that passed every
 * hard gate are ordered by expected value per unit of risk (after costs,
 * under the fat-tailed forecast), with the model-fit score only breaking
 * ties. This is the same ordering the historical walk-through was run with,
 * so what's shown first is what was tested. A rank is never a guarantee.
 */
export interface ExpectedEdgeDto {
  /** Expected P&L at expiry before costs (INR). */
  expectedValue: number;
  costs: number;
  /** expectedValue - costs. */
  netEdge: number;
  /** Max loss, or the worst stress loss when the loss is unlimited. */
  risk: number;
  /** netEdge / risk - the ranking key. */
  edgePerRisk: number;
  forecastVol: number;
  /** The hold it's measured over ("Next 7 days"); null = to expiry. */
  horizon?: string | null;
}

/** Close the position at `exitAt` rather than holding to expiry (holdingOutlook.holdingHorizon). */
export interface EdgeHorizon {
  exitAt: number;
  varianceYears: number;
  label: string;
}

export function computeExpectedEdge(input: {
  strategy: StrategyType;
  legs: StrategyLegDto[];
  payoff: PayoffDto;
  lotSize: number;
  spot: number;
  forecastVol: number | null;
  stressTest: StressTestDto;
  now: number;
  /** Measured over a hold that ends before expiry - the trader type's own (strategy.service). Omitted: to expiry. */
  horizon?: EdgeHorizon | null;
}): ExpectedEdgeDto | null {
  if (!input.forecastVol) return null;
  const horizon = input.horizon ?? null;
  const ev = horizon
    ? expectedValueAtExit(input.legs, input.lotSize, input.spot, input.forecastVol, horizon.exitAt, horizon.varianceYears)
    : expectedValueAtExpiry(input.strategy, input.legs, input.lotSize, input.spot, input.forecastVol, input.now);
  if (ev === null) return null;
  const costs = input.payoff.estimatedTransactionCost ?? 0;
  const risk = Math.max(1, input.payoff.netMaxLoss ?? input.payoff.maxLoss ?? Math.abs(input.stressTest.worstPnl));
  const netEdge = ev - costs;
  return {
    expectedValue: Math.round(ev * 100) / 100,
    costs: Math.round(costs * 100) / 100,
    netEdge: Math.round(netEdge * 100) / 100,
    risk: Math.round(risk * 100) / 100,
    edgePerRisk: Math.round((netEdge / risk) * 10000) / 10000,
    forecastVol: input.forecastVol,
    horizon: horizon?.label ?? null,
  };
}

type Rankable = { expectedEdge?: ExpectedEdgeDto | null; score: number };

/** Higher expected edge per unit of risk first; model fit breaks ties; unknown edge last. */
export function compareOpportunities(a: Rankable, b: Rankable): number {
  const ea = a.expectedEdge?.edgePerRisk ?? -Infinity;
  const eb = b.expectedEdge?.edgePerRisk ?? -Infinity;
  if (ea !== eb) return eb - ea;
  return b.score - a.score;
}

export function rankOpportunities<T extends Rankable>(list: T[]): T[] {
  return list.sort(compareOpportunities);
}

/** Identity of one exact set of contracts, in leg order - what the radar versions a setup by. */
export function structureKeyFor(legs: Array<{ action: string; optionType: string; strike: number; expiry: string }>): string {
  return legs.map((leg) => `${leg.action}:${leg.optionType}:${leg.strike}:${leg.expiry.slice(0, 10)}`).join("|");
}

/** The structure on screen for each strategy of one symbol, and since when (epoch ms). */
export type Incumbents = Partial<Record<StrategyType, {
  structureKey: string;
  since: number;
  challenger?: { structureKey: string; since: number } | null;
  /** The state the radar shows for this structure (its confirmed lifecycle) - so a detail page says the same. */
  shownState?: string | null;
  /** The grade the radar row shows for this structure - so the setup page and the lock warning agree with it. */
  shownGrade?: OpportunityGradeDto | null;
}>>;

/** A structure younger than this keeps its strikes while it still qualifies - time to read it before it changes. */
export const INCUMBENT_MIN_HOLD_MS = 60_000;
/** After that, a challenger needs this much more edge per risk (relative, with a 0.01 floor)... */
export const INCUMBENT_EDGE_MARGIN = 0.15;
/** ...or, at a similar edge, this many more score points to replace the structure on screen. */
export const INCUMBENT_SCORE_MARGIN = 5;

/**
 * Strike hysteresis: near-tied candidates would otherwise swap on any tick and supersede the
 * version the user is reading. The incumbent only loses to a clearly better structure.
 */
export function beatsIncumbent(challenger: Rankable, incumbent: Rankable): boolean {
  const ec = challenger.expectedEdge?.edgePerRisk ?? null;
  const ei = incumbent.expectedEdge?.edgePerRisk ?? null;
  if (ec !== null && ei === null) return true;
  if (ec === null && ei !== null) return false;
  if (ec !== null && ei !== null) {
    const margin = Math.max(0.01, Math.abs(ei) * INCUMBENT_EDGE_MARGIN);
    if (ec - ei > margin) return true;
    if (ei - ec > margin) return false;
  }
  return challenger.score - incumbent.score > INCUMBENT_SCORE_MARGIN;
}

/** Which of `best` and the incumbent's own candidate to show (the incumbent only when it still passed every gate). */
export function preferIncumbent<T extends Rankable>(best: T, incumbent: T | null, since: number | null, now: number): T {
  if (!incumbent || incumbent === best || since === null) return best;
  if (now - since < INCUMBENT_MIN_HOLD_MS) return incumbent;
  return beatsIncumbent(best, incumbent) ? best : incumbent;
}

/** A structure that beats the one on screen must keep beating it this long before it replaces it. */
export const CHALLENGER_CONFIRM_MS = 10_000;

/**
 * Which structure to show. A challenger that clearly beats the incumbent still has to keep winning for
 * CHALLENGER_CONFIRM_MS (several scans): a strike whose quote drops in and out would otherwise win for one scan,
 * vanish the next, and restart the setup (and its Ready confirmation) every minute. `pendingChallenger` is the
 * structure waiting to confirm, for the caller to remember. With no buildable incumbent, the best simply wins.
 */
export function chooseStructure<T extends Rankable>(
  best: T,
  incumbent: T | null,
  info: { since: number; challenger?: { structureKey: string; since: number } | null } | null,
  now: number,
  keyOf: (candidate: T) => string
): { pick: T; pendingChallenger: string | null } {
  if (!incumbent || !info || incumbent === best) return { pick: best, pendingChallenger: null };
  if (preferIncumbent(best, incumbent, info.since, now) === incumbent) return { pick: incumbent, pendingChallenger: null };
  const key = keyOf(best);
  const confirmed = info.challenger?.structureKey === key && now - info.challenger.since >= CHALLENGER_CONFIRM_MS;
  return confirmed ? { pick: best, pendingChallenger: null } : { pick: incumbent, pendingChallenger: key };
}

/** A rival setup on the same stock that points the other way must keep winning this long before it takes the row. */
export const LEAD_FLIP_CONFIRM_MS = 3 * 60_000;

/** Which strategy a stock's row shows, since when, and the rival waiting to confirm. */
export interface SymbolLead { strategy: string; since: number; challenger: { strategy: string; since: number } | null }

/**
 * The one setup a stock's row shows. Several strategies can qualify on one stock - a bullish and a bearish spread
 * in a range, say - and picking the best afresh each scan would swap the row "buy this / buy the opposite" on any
 * tick. The shown one keeps the row for INCUMBENT_MIN_HOLD_MS and then only loses to a clearly better rival that
 * keeps winning: CHALLENGER_CONFIRM_MS for the same direction, LEAD_FLIP_CONFIRM_MS for the opposite one.
 * `candidates` are best first; a shown strategy that no longer qualifies gives way at once.
 */
export function chooseSymbolLead<T extends Rankable & { strategy: string }>(candidates: T[], previous: SymbolLead | null, now: number, leanOf: (strategy: string) => string): { pick: T; lead: SymbolLead } {
  const best = candidates[0];
  const incumbent = previous ? candidates.find((candidate) => candidate.strategy === previous.strategy) ?? null : null;
  if (!incumbent || !previous) return { pick: best, lead: { strategy: best.strategy, since: now, challenger: null } };
  if (incumbent === best || preferIncumbent(best, incumbent, previous.since, now) === incumbent) return { pick: incumbent, lead: { ...previous, challenger: null } };
  const confirmMs = leanOf(best.strategy) === leanOf(incumbent.strategy) ? CHALLENGER_CONFIRM_MS : LEAD_FLIP_CONFIRM_MS;
  const challenger = previous.challenger?.strategy === best.strategy ? previous.challenger : { strategy: best.strategy, since: now };
  if (now - challenger.since >= confirmMs) return { pick: best, lead: { strategy: best.strategy, since: now, challenger: null } };
  return { pick: incumbent, lead: { ...previous, challenger } };
}
