import { env } from "../config/env.js";
import { istDateKey } from "../utils/marketHours.js";
import { correlatedGroupOf } from "./riskBudget.js";

/**
 * V2.3 VAL-05: one consolidated portfolio risk view - the figures the per-trade budgets (riskBudget.ts) and the Greek
 * exposure limits (portfolioRisk.service.ts) leave out:
 *   - combined STRESS loss: every position re-valued under the SAME market shock (-10% and +10%), summed. Tracked names
 *     are treated as moving with the index (beta ~1, as portfolioRisk.service assumes), so the shocks add up rather than
 *     diversify. A position whose stress P&L is unknown counts at -(its max loss), or a full per-underlying budget when
 *     that is unknown too - never as 0.
 *   - MARGIN utilisation: known margin of open positions + the candidate, over the available margin (broker funds, or the
 *     paper fund). Unknown margin is reported as unknown, not as 0.
 *   - OVERNIGHT exposure: max loss of positions carried past a session close (opened before today) plus the candidate
 *     when it is not an intraday trade.
 *   - SETTLEMENT exposure: stock options settle physically in India - strike x units of legs expiring within
 *     `settlementDays`, which can turn into a delivery obligation the account cannot fund.
 * Limits are operational assumptions (env.risk.*, RESEARCH_PENDING), not optimised values. Pure.
 */
export interface ViewPosition {
  underlyingSymbol: string;
  strategy: string;
  expiry: string;
  maxLoss: number | null;
  /** P&L under a -10% / +10% move of the underlying (INR, already x quantity). Null = unknown. */
  stress: { down10: number | null; up10: number | null } | null;
  marginRequired: number | null;
  openedAt: Date;
  /** Option legs, for settlement exposure: strike x units of each leg. */
  legs?: Array<{ optionType: string; strike: number; units: number; expiry: string }>;
  /** Squared off the same session (intraday) - not carried overnight. */
  intraday?: boolean;
}

export interface PortfolioView {
  positions: number;
  totalMaxLoss: number;
  unknownMaxLoss: number;
  stress: { down10: number; up10: number; worst: number; unknownPositions: number };
  margin: { used: number; unknownPositions: number; available: number | null; utilisationPercent: number | null };
  overnightMaxLoss: number;
  settlementNotional: number;
  byGroup: Record<string, { maxLoss: number; stressWorst: number }>;
  breaches: string[];
  limits: { stress: number; marginUtilisationPercent: number; overnight: number };
}

const INDEX_GROUP = "INDEX";

export function consolidatedPortfolioView(
  open: ViewPosition[],
  candidate: ViewPosition | null,
  ctx: { availableMargin: number | null; now?: Date; settlementDays?: number }
): PortfolioView {
  const r = env.risk;
  const now = ctx.now ?? new Date();
  const today = istDateKey(now);
  const all = candidate ? [...open, candidate] : [...open];
  const lossOf = (p: ViewPosition) => (p.maxLoss != null && Number.isFinite(p.maxLoss) ? Math.abs(p.maxLoss) : r.maxUnderlyingLoss);
  const stressOf = (p: ViewPosition, key: "down10" | "up10") => {
    const v = p.stress?.[key];
    return v != null && Number.isFinite(v) ? v : -lossOf(p);
  };
  const round = (x: number) => Math.round(x);

  let down10 = 0, up10 = 0, unknownStress = 0, totalMaxLoss = 0, unknownMaxLoss = 0, marginUsed = 0, unknownMargin = 0, overnight = 0, settlement = 0;
  const byGroup: PortfolioView["byGroup"] = {};
  const settlementCutoff = now.getTime() + (ctx.settlementDays ?? 2) * 86_400_000;
  for (const p of all) {
    if (p.stress?.down10 == null || p.stress?.up10 == null) unknownStress++;
    const d = stressOf(p, "down10"), u = stressOf(p, "up10");
    down10 += d;
    up10 += u;
    if (p.maxLoss == null) unknownMaxLoss++;
    totalMaxLoss += lossOf(p);
    if (p.marginRequired != null && Number.isFinite(p.marginRequired)) marginUsed += Math.max(0, p.marginRequired);
    else unknownMargin++;
    const carried = p === candidate ? !p.intraday : istDateKey(p.openedAt) < today && !p.intraday;
    if (carried) overnight += lossOf(p);
    const group = correlatedGroupOf(p.underlyingSymbol);
    if (group !== INDEX_GROUP) {
      for (const leg of p.legs ?? []) {
        if (leg.optionType !== "CE" && leg.optionType !== "PE") continue;
        if (Date.parse(`${leg.expiry.slice(0, 10)}T10:00:00Z`) <= settlementCutoff) settlement += Math.abs(leg.strike * leg.units);
      }
    }
    const g = (byGroup[group] ??= { maxLoss: 0, stressWorst: 0 });
    g.maxLoss += lossOf(p);
    g.stressWorst += Math.min(d, u);
  }
  const worst = Math.min(down10, up10);
  const available = ctx.availableMargin != null && ctx.availableMargin > 0 ? ctx.availableMargin : null;
  const utilisation = available !== null ? (marginUsed / available) * 100 : null;

  const breaches: string[] = [];
  const inr = (x: number) => `Rs ${round(x).toLocaleString("en-IN")}`;
  if (-worst > r.maxPortfolioStressLoss) breaches.push(`Combined 10% market move would lose ${inr(-worst)} across all positions (limit ${inr(r.maxPortfolioStressLoss)})`);
  if (utilisation !== null && utilisation > r.maxMarginUtilisationPercent) breaches.push(`Margin use would be ${Math.round(utilisation)}% of ${inr(available!)} available (limit ${r.maxMarginUtilisationPercent}%)`);
  if (overnight > r.maxOvernightLoss) breaches.push(`Positions held overnight could lose ${inr(overnight)} (limit ${inr(r.maxOvernightLoss)})`);
  if (settlement > 0 && available !== null && settlement > available) breaches.push(`Stock options settling within ${ctx.settlementDays ?? 2} days carry ${inr(settlement)} delivery value, more than the ${inr(available)} available`);

  for (const g of Object.values(byGroup)) {
    g.maxLoss = round(g.maxLoss);
    g.stressWorst = round(g.stressWorst);
  }
  return {
    positions: all.length,
    totalMaxLoss: round(totalMaxLoss),
    unknownMaxLoss,
    stress: { down10: round(down10), up10: round(up10), worst: round(worst), unknownPositions: unknownStress },
    margin: { used: round(marginUsed), unknownPositions: unknownMargin, available: available === null ? null : round(available), utilisationPercent: utilisation === null ? null : Math.round(utilisation * 10) / 10 },
    overnightMaxLoss: round(overnight),
    settlementNotional: round(settlement),
    byGroup,
    breaches,
    limits: { stress: r.maxPortfolioStressLoss, marginUtilisationPercent: r.maxMarginUtilisationPercent, overnight: r.maxOvernightLoss },
  };
}

/**
 * What a NEW candidate would breach: a limit counts against the candidate only when the candidate makes that figure worse
 * (a hedge that reduces the combined stress loss is never refused for stress, even when the book is already over).
 */
export function candidateBreaches(open: ViewPosition[], candidate: ViewPosition, ctx: { availableMargin: number | null; now?: Date; settlementDays?: number }): string[] {
  if (!env.risk.consolidatedView) return [];
  const before = consolidatedPortfolioView(open, null, ctx);
  const after = consolidatedPortfolioView(open, candidate, ctx);
  const r = env.risk;
  const inr = (x: number) => `Rs ${Math.round(x).toLocaleString("en-IN")}`;
  const out: string[] = [];
  if (after.stress.worst < before.stress.worst && -after.stress.worst > r.maxPortfolioStressLoss) out.push(`Combined 10% market move would lose ${inr(-after.stress.worst)} across all positions (limit ${inr(r.maxPortfolioStressLoss)})`);
  if (after.margin.used > before.margin.used && after.margin.utilisationPercent !== null && after.margin.utilisationPercent > r.maxMarginUtilisationPercent) out.push(`Margin use would be ${Math.round(after.margin.utilisationPercent)}% of ${inr(after.margin.available!)} available (limit ${r.maxMarginUtilisationPercent}%)`);
  if (after.overnightMaxLoss > before.overnightMaxLoss && after.overnightMaxLoss > r.maxOvernightLoss) out.push(`Positions held overnight could lose ${inr(after.overnightMaxLoss)} (limit ${inr(r.maxOvernightLoss)})`);
  if (after.settlementNotional > before.settlementNotional && after.margin.available !== null && after.settlementNotional > after.margin.available) out.push(`Stock options settling within ${ctx.settlementDays ?? 2} days would carry ${inr(after.settlementNotional)} delivery value, more than the ${inr(after.margin.available)} available`);
  return out;
}

/** Stress P&L at -10% / +10% from a payoff's own stress scenarios (null when absent). */
export function stressFromScenarios(scenarios: Array<{ movePercent: number; pnl: number }> | null | undefined): ViewPosition["stress"] {
  if (!scenarios?.length) return null;
  const at = (m: number) => scenarios.find((s) => Math.abs(s.movePercent - m) < 1e-9)?.pnl ?? null;
  return { down10: at(-10), up10: at(10) };
}

/**
 * An open tracked trade as a view position. Stress is re-valued at expiry from the spot recorded at lock (the
 * reference the trade's own plan used) for the OPEN lots; without a recorded spot it is unknown (counted at max loss).
 */
export function viewPositionFromTrade(
  trade: { underlyingSymbol: string; strategy: string; expiry: string; maxLoss: number | null; openedAt: Date; legs: unknown; lots: number; exitedLots?: number | null; lotSize: number; snapshot?: unknown },
  revalue: (legs: never[], spot: number, units: number) => number,
  opts: { intraday?: boolean } = {}
): ViewPosition {
  const openLots = Math.max(0, trade.lots - (trade.exitedLots ?? 0));
  const units = openLots * trade.lotSize;
  const legs = Array.isArray(trade.legs) ? (trade.legs as Array<{ optionType: string; strike: number; expiry: string; action?: string }>) : [];
  const spot = (trade.snapshot as { spot?: number } | null | undefined)?.spot;
  let stress: ViewPosition["stress"] = null;
  if (typeof spot === "number" && spot > 0 && legs.length && units > 0) {
    try {
      stress = { down10: revalue(legs as never[], spot * 0.9, units), up10: revalue(legs as never[], spot * 1.1, units) };
      if (!Number.isFinite(stress.down10!) || !Number.isFinite(stress.up10!)) stress = null;
    } catch {
      stress = null;
    }
  }
  const scaledMaxLoss = trade.maxLoss != null && trade.lots > 0 ? (Math.abs(trade.maxLoss) * openLots) / trade.lots : null;
  return {
    underlyingSymbol: trade.underlyingSymbol, strategy: trade.strategy, expiry: trade.expiry, maxLoss: scaledMaxLoss, stress, marginRequired: null, openedAt: trade.openedAt,
    legs: legs.map((l) => ({ optionType: l.optionType, strike: l.strike, units, expiry: l.expiry ?? trade.expiry })), intraday: opts.intraday,
  };
}
