import type { TraderType } from "@prisma/client";
import { env } from "../config/env.js";
import type { RankedOpportunityDto } from "../models/radar.model.js";
import type { ExpectedMoveDto, StrategyLegDto, StrategyType } from "../models/strategy.model.js";
import { blackScholes, normPdf } from "../utils/blackScholes.js";
import { legPricingInputs } from "./pricingInputs.js";
import { istDateKey } from "../utils/marketHours.js";
import { sessionFor } from "./exchangeCalendar.js";
import { computeExpectedMove, entryPrice, estimateTransactionCost, expectedValueAtExit } from "./payoff.service.js";
import { holdingPeriodFor, HOLDING_PERIODS, type HoldingModel } from "./traderProfile.js";
import { STRATEGY_CATALOG, strategyBias } from "./strategyCatalog.js";

/**
 * The radar's expected move and probability of profit are measured to expiry - right for a position held there,
 * meaningless for a scalper out in ten minutes. This is the same position read over the viewer's own holding period
 * (traderProfile.ts HOLDING_PERIODS), in three models:
 *
 *  - INTRADAY: trading-time variance (a session is 1/252 of a year's variance, as predictionEngine's SESSION_CLOSE
 *    range), wall-clock time decay, exit across the bid-ask spread;
 *  - SWING: calendar days of variance and decay, every leg repriced with Black-Scholes at its remaining life,
 *    exit across the spread;
 *  - EXPIRY: the payoff at the earliest expiry - expiring legs settle at intrinsic (no spread), a later leg is
 *    repriced (calendars).
 *
 * All three count round-trip charges, so "probability of profit" means the position is actually up when it's
 * closed. The underlying is lognormal at the ATM IV with no drift - the same distribution as the radar's own
 * estimateProbabilityOfProfit - so the horizon is the only thing that differs. Not a forecast; the radar's
 * to-expiry figures (gates, paper-trade calibration) are unchanged.
 */
export interface HoldingOutlookDto {
  model: HoldingModel;
  /** "Next 10 min", "Until the close (1h 25m)", "Next 7 days", "To expiry (4 Nov)". */
  label: string;
  /** Wall-clock time held - what time decay is charged for. */
  holdMinutes: number;
  /** 1-sigma move of the underlying over the hold. Null without an IV. */
  expectedMove: ExpectedMoveDto | null;
  /** % chance the position is up when it's closed at the end of the hold, after charges and the exit spread. Null without an IV. */
  probabilityOfProfit: number | null;
  /** Per-lot P&L at the end of the hold with the underlying 1 sigma up / down, after the same costs. */
  pnlAtMove: { up: number; down: number } | null;
  /** Per-lot round-trip charges plus the half-spread paid to exit - what the hold must earn back. */
  costToExit: number;
}

export interface HoldingOutlookInput {
  strategy: StrategyType;
  legs: StrategyLegDto[];
  spot: number;
  /** ATM IV (fraction); legs without their own IV use it. */
  atmIv: number | null;
}

const MINUTE = 60_000;
const MS_PER_YEAR = 365 * 86_400_000;
const SESSION_MINUTES = 375;
const TRADING_DAYS = 252;
const IST_OFFSET_MINUTES = 330;
const Z_STEP = 0.05;

const round2 = (x: number) => Math.round(x * 100) / 100;
/** An expiry's 15:30 IST close - traderProfile.daysToExpiry's convention. */
const expiryAt = (leg: StrategyLegDto) => Date.parse(`${leg.expiry.slice(0, 10)}T10:00:00.000Z`);

/** Trading minutes left in today's session, or null when no session is running. */
function minutesLeftInSession(now: number): number | null {
  const session = sessionFor(istDateKey(new Date(now)));
  if (!session) return null;
  const istMinutes = (Math.floor(now / MINUTE) + IST_OFFSET_MINUTES) % 1440;
  return istMinutes >= session.open && istMinutes < session.close ? session.close - istMinutes : null;
}

const duration = (minutes: number) => {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return h ? `${h}h${m ? ` ${m}m` : ""}` : `${m} min`;
};

/** The earliest option expiry among the legs (its 15:30 IST close), or null with no option leg. */
export function firstExpiryOf(legs: Array<Pick<StrategyLegDto, "optionType" | "expiry">>): number | null {
  const options = legs.filter((leg) => leg.optionType !== "EQ");
  return options.length ? Math.min(...options.map((leg) => expiryAt(leg as StrategyLegDto))) : null;
}

/** When a position held by this trader type is closed, and the variance it's exposed to until then. */
export interface HoldingHorizon {
  model: HoldingModel;
  label: string;
  /** When it's closed - the earliest expiry at most. */
  exitAt: number;
  holdMs: number;
  /** Variance time in years: trading-session time for an intraday hold, calendar time otherwise. */
  varianceYears: number;
}

/**
 * The hold a trader type gives this structure (holdingPeriodFor), cut at the earliest expiry. Shared by the outlook
 * shown to the viewer and the engine's expected edge over the hold, so both read the same exit.
 */
export function holdingHorizon(traderType: TraderType, strategy: StrategyType, firstExpiry: number, now = Date.now()): HoldingHorizon | null {
  const untilExpiry = firstExpiry - now;
  if (!(untilExpiry > 0)) return null;

  const period = holdingPeriodFor(traderType, strategy);
  let model = period.model;
  let holdMs = untilExpiry;
  let varianceYears = untilExpiry / MS_PER_YEAR;
  let label = "";
  if (model === "INTRADAY") {
    // Market shut: a full session from the next open.
    const left = minutesLeftInSession(now);
    const minutes = Math.max(1, Math.min(period.minutes ?? SESSION_MINUTES, left ?? SESSION_MINUTES));
    holdMs = minutes * MINUTE;
    varianceYears = minutes / SESSION_MINUTES / TRADING_DAYS;
    label = period.minutes !== null ? `Next ${duration(minutes)}` : left !== null ? `Until the close (${duration(minutes)})` : `A full session (${duration(minutes)})`;
  } else if (model === "SWING") {
    const days = period.days ?? 0;
    holdMs = days * 86_400_000;
    varianceYears = days / 365;
    label = `Next ${days} day${days === 1 ? "" : "s"}`;
  }
  if (model === "EXPIRY" || holdMs >= untilExpiry) {
    model = "EXPIRY";
    holdMs = untilExpiry;
    varianceYears = untilExpiry / MS_PER_YEAR;
    label = `To expiry (${new Date(firstExpiry).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" })})`;
  }
  return { model, label, exitAt: now + holdMs, holdMs, varianceYears };
}

export function holdingOutlook(traderType: TraderType, input: HoldingOutlookInput, now = Date.now()): HoldingOutlookDto | null {
  const { strategy, legs, spot } = input;
  const options = legs.filter((leg) => leg.optionType !== "EQ");
  if (!(spot > 0) || options.length === 0) return null;
  const firstExpiry = firstExpiryOf(legs);
  const horizon = firstExpiry === null ? null : holdingHorizon(traderType, strategy, firstExpiry, now);
  if (!horizon) return null;
  const { model, label, holdMs, varianceYears } = horizon;

  const exitAt = now + holdMs;
  const lotSize = options[0].lotSize;
  const legIvs = options.map((leg) => leg.iv).filter((iv): iv is number => typeof iv === "number" && iv > 0);
  const sigma = input.atmIv && input.atmIv > 0 ? input.atmIv : legIvs.length ? legIvs.reduce((a, b) => a + b, 0) / legIvs.length : null;
  const settles = (leg: StrategyLegDto) => leg.optionType !== "EQ" && expiryAt(leg) <= exitAt;
  // Closing a leg that's still alive crosses half the spread it opened against; a leg that settles doesn't trade.
  const exitSpread = legs.reduce((sum, leg) => {
    if (leg.existingPosition || settles(leg) || !(leg.bid !== null && leg.ask !== null && leg.bid > 0 && leg.ask >= leg.bid)) return sum;
    return sum + ((leg.ask - leg.bid) / 2) * lotSize;
  }, 0);
  const costToExit = round2(estimateTransactionCost(legs, lotSize) + exitSpread);
  const base = { model, label, holdMinutes: Math.round(holdMs / MINUTE), costToExit };
  if (!sigma) return { ...base, expectedMove: null, probabilityOfProfit: null, pnlAtMove: null };

  const pnlAt = (price: number): number | null => {
    let pnl = 0;
    for (const leg of legs) {
      let value: number;
      if (leg.optionType === "EQ") value = price;
      else {
        const intrinsic = leg.optionType === "CE" ? Math.max(0, price - leg.strike) : Math.max(0, leg.strike - price);
        const remainingYears = (expiryAt(leg) - exitAt) / MS_PER_YEAR;
        if (remainingYears <= 0) value = intrinsic;
        else {
          const pi = legPricingInputs(leg, exitAt, remainingYears);
          const priced = blackScholes({ optionType: leg.optionType, spot: price, strike: leg.strike, timeYears: remainingYears, iv: leg.iv && leg.iv > 0 ? leg.iv : sigma, rate: pi.rate, dividendYield: pi.dividendYield });
          if (!priced) return null;
          value = priced.price;
        }
      }
      pnl += (leg.action === "BUY" ? value - entryPrice(leg) : entryPrice(leg) - value) * lotSize;
    }
    return pnl - costToExit;
  };

  const sigmaT = sigma * Math.sqrt(varianceYears);
  let probability = 0;
  for (let z = -6; z <= 6; z += Z_STEP) {
    const pnl = pnlAt(spot * Math.exp(-0.5 * sigmaT * sigmaT + sigmaT * z));
    if (pnl === null) return { ...base, expectedMove: null, probabilityOfProfit: null, pnlAtMove: null };
    if (pnl > 0) probability += normPdf(z) * Z_STEP;
  }

  const expectedMove = computeExpectedMove(spot, sigma, varianceYears * 365);
  const up = expectedMove ? pnlAt(spot + expectedMove.points) : null;
  const down = expectedMove ? pnlAt(spot - expectedMove.points) : null;
  return {
    ...base,
    expectedMove,
    probabilityOfProfit: Math.round(Math.min(1, probability) * 1000) / 10,
    pnlAtMove: up !== null && down !== null ? { up: round2(up), down: round2(down) } : null,
  };
}

/**
 * Below this chance of profit over the viewer's own hold (after charges and the exit spread), a setup isn't offered
 * to them: it pays only if held far longer than they hold - an iron condor's decay over a ten-minute scalp, say.
 * To-expiry holds are left to the engine's own gates. A starting point, not a fitted value.
 */
export const MIN_HOLDING_CHANCE = 25;

/**
 * Why this setup doesn't suit the viewer's holding period, or null: too small a chance of being up at the end of it,
 * or - for a trade that needs the price to move - a typical (1-sigma) move its way over the hold still losing once
 * charges and the exit spread are paid. A trade that can't pay its round trip on an ordinary favourable move has
 * nothing left for the hold to earn.
 */
export function holdingBlockReason(outlook: HoldingOutlookDto | null | undefined, strategy?: StrategyType): string | null {
  if (!outlook || outlook.model === "EXPIRY") return null;
  const hold = outlook.label.toLowerCase();
  if (outlook.probabilityOfProfit !== null && outlook.probabilityOfProfit < MIN_HOLDING_CHANCE) {
    return `Over your holding period (${hold}) the chance of profit after charges and the exit spread is ${Math.round(outlook.probabilityOfProfit)}% - it pays only if held much longer`;
  }
  const bias = strategy ? strategyBias(strategy) : null;
  const move = outlook.expectedMove?.points;
  if (!outlook.pnlAtMove || !move || (bias !== "UP" && bias !== "DOWN" && bias !== "VOLATILITY")) return null;
  const best = bias === "UP" ? outlook.pnlAtMove.up : bias === "DOWN" ? outlook.pnlAtMove.down : Math.max(outlook.pnlAtMove.up, outlook.pnlAtMove.down);
  if (best > 0) return null;
  const which = bias === "UP" ? "up" : bias === "DOWN" ? "down" : "either way";
  return `Over your holding period (${hold}) a typical move ${which} (${Math.round(move * 100) / 100} points) still loses ₹${Math.round(-best)} per lot after charges and the exit spread - the move this hold can expect doesn't pay for the trade`;
}

/** Splits rows already read over the viewer's hold (applyHoldingOutlook) into those offered and those that don't suit it. */
export function splitByHolding(opportunities: RankedOpportunityDto[]): { kept: RankedOpportunityDto[]; blocked: Array<{ underlyingSymbol: string; strategy: RankedOpportunityDto["strategy"]; strategyLabel: string; reason: string }> } {
  const kept: RankedOpportunityDto[] = [];
  const blocked: Array<{ underlyingSymbol: string; strategy: RankedOpportunityDto["strategy"]; strategyLabel: string; reason: string }> = [];
  for (const opp of opportunities) {
    const reason = holdingBlockReason(opp.holdingOutlook, opp.strategy);
    if (reason) blocked.push({ underlyingSymbol: opp.underlyingSymbol, strategy: opp.strategy, strategyLabel: opp.strategyLabel, reason });
    else kept.push(opp);
  }
  return { kept, blocked };
}

/**
 * The shared radar list measures each setup's expected edge to expiry (it has no viewer). Locking re-runs the engine
 * for the viewer, and for a multi-day (SWING) hold that ends before expiry the gate measures the edge over that hold
 * instead (strategyGates: EXPECTED_EDGE_BELOW_COSTS). So the list showed setups as "Ready, +₹925 expected" that the
 * lock then refused ("₹116 over your hold doesn't beat costs + risk buffer"). Here every row of a viewer with such a
 * hold gets the same measure and the same bar: its expected edge is restated over the hold, and a row that falls below
 * costs + the risk buffer moves to blockedForYou with the lock's own reason. Rows without a SWING hold, without an edge
 * to restate, or that hedge a holding (requiresHolding - the gate skips them too) pass unchanged.
 */
export function splitByHoldEdge(
  opportunities: RankedOpportunityDto[],
  traderType: TraderType | null | undefined,
  now = Date.now()
): { kept: RankedOpportunityDto[]; blocked: Array<{ underlyingSymbol: string; strategy: RankedOpportunityDto["strategy"]; strategyLabel: string; reason: string }> } {
  if (!traderType) return { kept: opportunities, blocked: [] };
  const kept: RankedOpportunityDto[] = [];
  const blocked: Array<{ underlyingSymbol: string; strategy: RankedOpportunityDto["strategy"]; strategyLabel: string; reason: string }> = [];
  const r = (value: number, places: number) => Math.round(value * 10 ** places) / 10 ** places;
  for (const opp of opportunities) {
    const base = opp.expectedEdge;
    const firstExpiry = firstExpiryOf(opp.legs ?? []);
    const hold = base && firstExpiry !== null && !STRATEGY_CATALOG[opp.strategy]?.requiresHolding ? holdingHorizon(traderType, opp.strategy, firstExpiry, now) : null;
    const lotSize = opp.legs?.find((leg) => leg.optionType !== "EQ")?.lotSize ?? opp.legs?.[0]?.lotSize ?? 1;
    const ev = base && hold?.model === "SWING" ? expectedValueAtExit(opp.legs, lotSize, opp.spotPrice, base.forecastVol, hold.exitAt, hold.varianceYears) : null;
    if (!base || !hold || ev === null) {
      kept.push(opp);
      continue;
    }
    const netEdge = ev - base.costs;
    const buffer = (env.strategy.edgeRiskBufferPercent / 100) * base.risk;
    if (netEdge < buffer) {
      blocked.push({
        underlyingSymbol: opp.underlyingSymbol,
        strategy: opp.strategy,
        strategyLabel: opp.strategyLabel,
        reason: `Expected edge over your hold (${hold.label.toLowerCase()}, closed across the spread) ₹${r(ev, 2)} doesn't beat costs ₹${r(base.costs, 2)} + risk buffer ₹${r(buffer, 2)}`,
      });
      continue;
    }
    kept.push({ ...opp, expectedEdge: { ...base, expectedValue: r(ev, 2), netEdge: r(netEdge, 2), edgePerRisk: r(netEdge / base.risk, 4), horizon: hold.label } });
  }
  return { kept, blocked };
}

/**
 * Re-orders the intraday-model rows of an intraday viewer's already-gated list by the hold's
 * probability of profit.
 *
 * For SCALPER / INTRADAY_TRADER the shared list is ordered by expected edge per risk, which is a
 * TO-EXPIRY figure that doesn't describe a same-day trade: a driftless intraday expected value is
 * near-zero-to-negative for every row, so it can neither rank them nor say which is the best scalp.
 * The one hold-aware, strategy-agnostic signal already computed by applyHoldingOutlook is the
 * probability the position is up at the end of the hold after charges and the exit spread - so we
 * order on that (highest first). It is a sensible ordering heuristic for same-day trades, not a
 * proven-optimal edge, and it never changes which setups are eligible - only the order.
 *
 * Scoped to match the frontend's BEST sort (radarView.ts), so the server's canonical order and the
 * screen agree: only two INTRADAY-model rows are compared by probability of profit. A requiresHolding
 * strategy that stays to-expiry even for an intraday viewer keeps its slot and its expected-edge
 * order - its to-expiry probability is not comparable to an intraday one. Rows without a probability
 * keep their incoming order behind those that have one. Non-intraday viewers are returned untouched
 * (their rank already uses the hold's expected value where it applies). Callers reassign `rank`.
 */
export function rankForShortHold(opportunities: RankedOpportunityDto[], traderType: TraderType | null | undefined): RankedOpportunityDto[] {
  if (!traderType || HOLDING_PERIODS[traderType].model !== "INTRADAY") return opportunities;
  // Reorder only the intraday-model rows, in place among the slots they already occupy; every other
  // row stays put. This keeps a well-defined ordering (no mixed-key comparator) and never compares a
  // to-expiry probability against an intraday one.
  const intraSlots: number[] = [];
  const intraRows: Array<{ opp: RankedOpportunityDto; index: number }> = [];
  opportunities.forEach((opp, index) => {
    if (opp.holdingOutlook?.model === "INTRADAY") {
      intraSlots.push(index);
      intraRows.push({ opp, index });
    }
  });
  if (intraRows.length < 2) return opportunities;
  intraRows.sort((a, b) => {
    const pa = a.opp.holdingOutlook?.probabilityOfProfit ?? null;
    const pb = b.opp.holdingOutlook?.probabilityOfProfit ?? null;
    if (pa === null && pb === null) return a.index - b.index; // both unknown: keep incoming order
    if (pa === null) return 1; // a unknown -> after b
    if (pb === null) return -1; // b unknown -> after a
    if (pb !== pa) return pb - pa; // higher hold probability of profit first
    return a.index - b.index; // tie: keep incoming (expected-edge) order
  });
  const result = opportunities.slice();
  intraSlots.forEach((slot, k) => {
    result[slot] = intraRows[k].opp;
  });
  return result;
}

/** Each radar row read over the viewer's holding period. No trader type: unchanged. */
export function applyHoldingOutlook(opportunities: RankedOpportunityDto[], traderType: TraderType | null | undefined, now = Date.now()): RankedOpportunityDto[] {
  if (!traderType) return opportunities;
  return opportunities.map((opp) => ({
    ...opp,
    holdingOutlook: holdingOutlook(traderType, { strategy: opp.strategy, legs: opp.legs, spot: opp.spotPrice, atmIv: opp.marketEvidence?.averageIv ?? null }, now),
  }));
}
