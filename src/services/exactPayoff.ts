/**
 * V2.3 OPT-02: exact expiry payoff for SAME-EXPIRY structures (options legs plus optional underlying legs).
 *
 * At expiry every leg is piecewise-linear in the underlying price S with kinks only at strikes, so the portfolio
 *   P&L(S) = sum_i sign_i * qty_i * (payoff_i(S) - premium_i) - costs
 * is piecewise-linear with breakpoints {0, K_1..K_n}. Its extremes on [0, inf) are therefore at S = 0, at a strike, or
 * at infinity (decided by the slope above the highest strike). No price grid is involved: the result is exact, and an
 * unbounded side is reported as UNLIMITED, never as a large finite number from a scan.
 *
 * Multi-expiry structures (calendar / diagonal) are NOT handled here - a leg alive after the first expiry has time
 * value, so its P&L is a model scenario estimate (see payoff.service calendar branch), never an exact maximum.
 */

export interface ExactLeg {
  action: "BUY" | "SELL";
  optionType: "CE" | "PE" | "EQ";
  /** Ignored for EQ. */
  strike: number;
  /** Entry price per unit (premium for options, price for EQ). */
  price: number;
  /** Units (lot size x lots). */
  units: number;
}

export interface ExactPayoff {
  /** null = unlimited. */
  maxProfit: number | null;
  /** null = unlimited (positive number = the loss). */
  maxLoss: number | null;
  breakevens: number[];
  /** Net premium paid (+) or received (-) for option legs, before costs. */
  netDebit: number;
  /** Long calls - short calls (units); != 0 means the upside is not fully hedged. */
  callImbalance: number;
  /** Long puts - short puts (units). */
  putImbalance: number;
  /** P&L slope (per 1 point of S) above the highest strike. */
  upperSlope: number;
  /** P&L at S = 0. */
  pnlAtZero: number;
}

const r2 = (x: number) => Math.round(x * 100) / 100;

export function legValueAtExpiry(leg: Pick<ExactLeg, "optionType" | "strike">, s: number): number {
  if (leg.optionType === "EQ") return s;
  return leg.optionType === "CE" ? Math.max(0, s - leg.strike) : Math.max(0, leg.strike - s);
}

/** Exact P&L at expiry for underlying price `s`, net of `costs` (rupees, one-off). */
export function exactPnlAt(legs: readonly ExactLeg[], s: number, costs = 0): number {
  let pnl = -costs;
  for (const leg of legs) {
    const sign = leg.action === "BUY" ? 1 : -1;
    pnl += sign * leg.units * (legValueAtExpiry(leg, s) - leg.price);
  }
  return pnl;
}

export function exactExpiryPayoff(legs: readonly ExactLeg[], costs = 0): ExactPayoff {
  if (!legs.length) throw new Error("exactExpiryPayoff: no legs");
  for (const leg of legs) {
    if (!(leg.units > 0) || !Number.isFinite(leg.price) || (leg.optionType !== "EQ" && !(leg.strike >= 0))) throw new Error("exactExpiryPayoff: invalid leg");
  }
  const strikes = [...new Set(legs.filter((l) => l.optionType !== "EQ").map((l) => l.strike))].sort((a, b) => a - b);
  const points = [0, ...strikes.filter((k) => k > 0)];
  const values = points.map((s) => exactPnlAt(legs, s, costs));

  // Slope above the highest strike: every call and every underlying leg moves 1:1 with S.
  let upperSlope = 0;
  let callImbalance = 0;
  let putImbalance = 0;
  let netDebit = 0;
  for (const leg of legs) {
    const sign = leg.action === "BUY" ? 1 : -1;
    if (leg.optionType === "CE" || leg.optionType === "EQ") upperSlope += sign * leg.units;
    if (leg.optionType === "CE") callImbalance += sign * leg.units;
    if (leg.optionType === "PE") putImbalance += sign * leg.units;
    if (leg.optionType !== "EQ") netDebit += sign * leg.units * leg.price;
  }

  const finiteMax = Math.max(...values);
  const finiteMin = Math.min(...values);
  const maxProfit = upperSlope > 0 ? null : r2(Math.max(0, finiteMax));
  const maxLoss = upperSlope < 0 ? null : r2(Math.max(0, -finiteMin));

  // Exact breakevens: roots of each linear segment, plus the open segment above the top breakpoint.
  const breakevens: number[] = [];
  const push = (x: number) => {
    const v = r2(x);
    if (!breakevens.some((b) => Math.abs(b - v) < 0.005)) breakevens.push(v);
  };
  for (let i = 0; i < points.length; i++) {
    if (values[i] === 0 && (i > 0 || points.length === 1)) push(points[i]);
    if (i + 1 < points.length) {
      const [a, b, fa, fb] = [points[i], points[i + 1], values[i], values[i + 1]];
      if ((fa < 0 && fb > 0) || (fa > 0 && fb < 0)) push(a + ((0 - fa) * (b - a)) / (fb - fa));
    }
  }
  const top = points[points.length - 1];
  const fTop = values[values.length - 1];
  if (upperSlope !== 0 && Math.sign(fTop) === -Math.sign(upperSlope) && fTop !== 0) push(top - fTop / upperSlope);
  if (fTop === 0 && points.length > 1) push(top);
  breakevens.sort((a, b) => a - b);

  return { maxProfit, maxLoss, breakevens, netDebit: r2(netDebit), callImbalance, putImbalance, upperSlope, pnlAtZero: r2(values[0]) };
}
