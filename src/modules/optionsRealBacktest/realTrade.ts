import type { PredictionDto } from "../../models/prediction.model.js";
import type { OptionDailyQuoteRow } from "../../services/optionHistory.service.js";

/**
 * One options decision priced on REAL recorded closing quotes (OptionDailyQuote) instead of Black-Scholes. Pure.
 *
 * Mirrors the modelled backtest's decision rule (backtest.service settle) so the two are directly comparable:
 *   UP      -> Bull Call Spread: buy the strike nearest spot, sell the strike nearest spot + 1σ (calls)
 *   DOWN    -> Bear Put Spread:  buy the strike nearest spot, sell the strike nearest spot - 1σ (puts)
 *   NEUTRAL -> Iron Condor: sell ±1σ, buy ±1.5σ
 * σ = half the prediction's expected range. Strikes snap to the nearest RECORDED strike with a two-sided quote.
 * Expiry: the nearest recorded expiry on or after the exit day (held, never rolled).
 *
 * Execution: enter at the day's closing ask (buy) / bid (sell); exit `horizon` trading days later at the closing bid
 * (to sell bought legs) / ask (to buy back sold legs). If the contract expires on the exit day, it settles at intrinsic
 * value on that day's underlying close. A missing quote skips the trade (counted) - nothing is filled in.
 */

export type SkipReason = "UNCERTAIN" | "NO_RANGE" | "NO_CHAIN" | "NO_EXPIRY" | "NO_STRIKES" | "NO_EXIT_QUOTE";

export interface RealLeg {
  action: "BUY" | "SELL";
  optionType: "CE" | "PE";
  strike: number;
  expiry: string;
  entry: number;
  exit: number;
  exitSource: "QUOTE" | "INTRINSIC";
}

export interface RealTrade {
  symbol: string;
  date: string;
  exitDate: string;
  strategy: "BULL_CALL_SPREAD" | "BEAR_PUT_SPREAD" | "IRON_CONDOR";
  direction: PredictionDto["direction"];
  probabilityUp: number;
  spot: number;
  exitSpot: number;
  legs: RealLeg[];
  /** Per one unit (multiply by lot size for ₹ per lot). */
  grossPerUnit: number;
  costPerUnit: number;
  netPerUnit: number;
  /** Max loss per unit of the structure as entered (debit, or wing width - credit). */
  riskPerUnit: number;
  /** % of spot, per unit - the same unit the modelled backtest reports. */
  pnlPercent: number;
  grossPnlPercent: number;
  costPercent: number;
  returnPercent: number;
  directionHit: boolean | null;
  inExpectedRange: boolean | null;
}

const r4 = (x: number) => Math.round(x * 10000) / 10000;

export function buildRealTrade(input: {
  symbol: string;
  date: string;
  exitDate: string;
  prediction: PredictionDto;
  /** Underlying close on the decision day and the exit day (daily bars). */
  spot: number;
  exitSpot: number;
  chainEntry: OptionDailyQuoteRow[];
  chainExit: OptionDailyQuoteRow[];
  /** Round-trip charges per unit for these legs at their entry premiums. */
  costPerUnit: (legs: Array<{ action: "BUY" | "SELL"; optionType: "CE" | "PE"; strike: number; premium: number }>) => number;
}): { trade: RealTrade } | { skip: SkipReason } {
  const { prediction: p } = input;
  if (p.direction === "UNCERTAIN") return { skip: "UNCERTAIN" };
  const range = p.expectedRange;
  if (!range) return { skip: "NO_RANGE" };
  const sigma = (range.upperBound - range.lowerBound) / 2;
  if (!(sigma > 0)) return { skip: "NO_RANGE" };
  const usable = input.chainEntry.filter((q) => q.bid > 0 && q.ask > 0 && q.ask >= q.bid);
  if (usable.length === 0) return { skip: "NO_CHAIN" };
  const spot = usable[0].underlyingPrice > 0 ? usable[0].underlyingPrice : input.spot;
  const expiry = [...new Set(usable.map((q) => q.expiry))].filter((e) => e >= input.exitDate).sort()[0];
  if (!expiry) return { skip: "NO_EXPIRY" };

  const quote = (type: "CE" | "PE", strike: number) => usable.find((q) => q.expiry === expiry && q.optionType === type && q.strike === strike);
  const strikes = (type: "CE" | "PE") => usable.filter((q) => q.expiry === expiry && q.optionType === type).map((q) => q.strike).sort((a, b) => a - b);
  // Nearest recorded strike; an exact tie goes to the strike further from spot, so a wing is never narrower than the rule.
  const snap = (type: "CE" | "PE", target: number) => {
    const list = strikes(type);
    return list.length
      ? list.reduce((best, s) => {
          const d = Math.abs(s - target) - Math.abs(best - target);
          return d < 0 || (d === 0 && Math.abs(s - spot) > Math.abs(best - spot)) ? s : best;
        }, list[0])
      : null;
  };

  type Spec = { action: "BUY" | "SELL"; optionType: "CE" | "PE"; strike: number | null };
  let strategy: RealTrade["strategy"];
  let specs: Spec[];
  if (p.direction === "UP") {
    strategy = "BULL_CALL_SPREAD";
    specs = [{ action: "BUY", optionType: "CE", strike: snap("CE", spot) }, { action: "SELL", optionType: "CE", strike: snap("CE", spot + sigma) }];
  } else if (p.direction === "DOWN") {
    strategy = "BEAR_PUT_SPREAD";
    specs = [{ action: "BUY", optionType: "PE", strike: snap("PE", spot) }, { action: "SELL", optionType: "PE", strike: snap("PE", spot - sigma) }];
  } else {
    strategy = "IRON_CONDOR";
    specs = [
      { action: "SELL", optionType: "CE", strike: snap("CE", spot + sigma) },
      { action: "BUY", optionType: "CE", strike: snap("CE", spot + 1.5 * sigma) },
      { action: "SELL", optionType: "PE", strike: snap("PE", spot - sigma) },
      { action: "BUY", optionType: "PE", strike: snap("PE", spot - 1.5 * sigma) },
    ];
  }
  if (specs.some((s) => s.strike === null)) return { skip: "NO_STRIKES" };
  const k = specs.map((s) => s.strike as number);
  // The snapped strikes must still form the structure (distinct, in order) - otherwise it isn't that strategy.
  const valid = strategy === "BULL_CALL_SPREAD" ? k[1] > k[0] : strategy === "BEAR_PUT_SPREAD" ? k[1] < k[0] : k[1] > k[0] && k[3] < k[2] && k[0] > k[2];
  if (!valid) return { skip: "NO_STRIKES" };

  const expiresAtExit = expiry <= input.exitDate;
  const exitUnderlying = input.chainExit.find((q) => q.underlyingPrice > 0)?.underlyingPrice ?? input.exitSpot;
  const legs: RealLeg[] = [];
  for (const s of specs) {
    const strike = s.strike as number;
    const entryQuote = quote(s.optionType, strike)!;
    const entry = s.action === "BUY" ? entryQuote.ask : entryQuote.bid;
    let exit: number;
    let exitSource: RealLeg["exitSource"];
    if (expiresAtExit) {
      exit = s.optionType === "CE" ? Math.max(0, exitUnderlying - strike) : Math.max(0, strike - exitUnderlying);
      exitSource = "INTRINSIC";
    } else {
      const q = input.chainExit.find((x) => x.expiry === expiry && x.optionType === s.optionType && x.strike === strike && x.bid > 0 && x.ask > 0);
      if (!q) return { skip: "NO_EXIT_QUOTE" };
      exit = s.action === "BUY" ? q.bid : q.ask;
      exitSource = "QUOTE";
    }
    legs.push({ action: s.action, optionType: s.optionType, strike, expiry, entry, exit, exitSource });
  }

  const gross = legs.reduce((sum, l) => sum + (l.action === "BUY" ? l.exit - l.entry : l.entry - l.exit), 0);
  const cost = input.costPerUnit(legs.map((l) => ({ action: l.action, optionType: l.optionType, strike: l.strike, premium: l.entry })));
  const net = gross - cost;
  const debit = legs.reduce((sum, l) => sum + (l.action === "BUY" ? l.entry : -l.entry), 0);
  const risk = strategy === "IRON_CONDOR" ? Math.max(k[1] - k[0], k[2] - k[3]) + debit : debit;
  const exitSpot = expiresAtExit ? exitUnderlying : input.exitSpot;
  const pct = (x: number) => r4((x / spot) * 100);
  return {
    trade: {
      symbol: input.symbol, date: input.date, exitDate: input.exitDate, strategy, direction: p.direction, probabilityUp: p.probabilityUp,
      spot, exitSpot, legs, grossPerUnit: r4(gross), costPerUnit: r4(cost), netPerUnit: r4(net), riskPerUnit: r4(risk),
      pnlPercent: pct(net), grossPnlPercent: pct(gross), costPercent: pct(cost),
      returnPercent: Math.round(((exitSpot - spot) / spot) * 100 * 1000) / 1000,
      directionHit: p.direction === "UP" ? exitSpot > spot : p.direction === "DOWN" ? exitSpot < spot : Math.abs(exitSpot - spot) < sigma,
      inExpectedRange: exitSpot >= range.lowerBound && exitSpot <= range.upperBound,
    },
  };
}
