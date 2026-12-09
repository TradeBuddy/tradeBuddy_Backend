/**
 * Momentum V2 exits (pure). Each rule is checked on its own; the first that fires closes the trade. The rules are the
 * option-premium stop, the index stop, the capital-risk stop, momentum failure and time, plus the profit booking.
 * The protective floor on the premium (stop, cost-adjusted break-even, dynamic trailing) only ever moves up: a
 * stop is never widened.
 */
import type { MomentumV2Config } from "./config.js";
import type { Side } from "./engine.js";
import { profitRetentionFloor } from "../profitProtection.js";

export interface V2Position {
  side: Side;
  qty: number;
  /** Premium paid per unit (the fill). */
  entry: number;
  /** Round-trip charges per unit, estimated at entry - the break-even floor covers them. */
  costPerUnit: number;
  enteredAtMin: number;
  /** V1's index stop, fixed at entry. */
  indexStop: number;
  /** Best exit price seen so far. */
  peak: number;
  /** The premium floor; starts at the premium stop and only moves up. */
  floor: number;
  /** Which rule last raised the floor. */
  floorRule: "PREMIUM_STOP" | "BREAK_EVEN" | "TRAILING" | "V1_GAIN_LOCK" | "NONE";
  /** Closed 5-minute bars since entry that closed against the trade. */
  againstBars: number;
}

export type ExitRule = "TIME" | "CAPITAL_RISK" | "PREMIUM_STOP" | "BREAK_EVEN" | "TRAILING" | "V1_GAIN_LOCK" | "INDEX_STOP" | "BOOK_PROFIT" | "MOMENTUM_FAILURE" | "STALE";

export interface ExitMarket {
  minutes: number;
  /** Executable exit price now (the bid) and its best / worst since the last check. */
  premium: number;
  premiumHigh?: number;
  premiumLow?: number;
  index: number;
  /** Index extreme against the trade since the last check (for the index stop). */
  indexAdverse?: number;
  /** Bar replay: the option's price when the index touched the stop (else the current price is used). */
  premiumAtIndexStop?: number;
  /** A 5-minute bar just closed: its close and the session average at that point. */
  barClose?: { close: number; sessionAverage: number } | null;
}

export function openPosition(input: { side: Side; qty: number; entry: number; charges: number; minutes: number; indexStop: number }, cfg: MomentumV2Config): V2Position {
  const stop = cfg.rules.premiumStop ? input.entry * (1 - cfg.exits.premiumStop) : 0;
  return { side: input.side, qty: input.qty, entry: input.entry, costPerUnit: input.charges / input.qty, enteredAtMin: input.minutes, indexStop: input.indexStop, peak: input.entry, floor: stop, floorRule: cfg.rules.premiumStop ? "PREMIUM_STOP" : "NONE", againstBars: 0 };
}

/** The premium floor after the peak moved (never lower than before). Pure. */
export function raiseFloor(pos: V2Position, peak: number, cfg: MomentumV2Config): Pick<V2Position, "floor" | "floorRule"> {
  let floor = pos.floor, rule = pos.floorRule;
  const gain = peak / pos.entry - 1;
  const lift = (value: number, why: V2Position["floorRule"]) => { if (value > floor) { floor = value; rule = why; } };
  if (cfg.rules.breakEven && gain >= cfg.exits.breakEvenArm) lift(pos.entry + pos.costPerUnit, "BREAK_EVEN");
  if (cfg.rules.trailing && cfg.exits.trailMode === "PROFIT_RETENTION") {
    const floorNow = profitRetentionFloor({ entry: pos.entry, peak, retention: cfg.exits.retention ?? 0.5, costPerUnit: pos.costPerUnit, armAtGain: cfg.exits.retentionArm ?? 0 });
    if (floorNow !== null) lift(floorNow, "TRAILING");
  } else if (cfg.rules.trailing) {
    const tier = [...cfg.exits.trail].reverse().find((t) => gain >= t.arm);
    if (tier) lift(peak * (1 - tier.giveback), "TRAILING");
  } else if (gain >= 0.2) {
    lift(peak * (1 - 0.25), "V1_GAIN_LOCK"); // V1: armed at +20%, sold on a 25% fall from the best
  }
  return { floor, floorRule: rule };
}

/** The exit now, if any, and the position with its peak / floor / counters updated. Pure. */
export function evaluateExit(pos: V2Position, m: ExitMarket, cfg: MomentumV2Config): { exit: { rule: ExitRule; reason: string; price: number } | null; position: V2Position } {
  const e = cfg.exits;
  const high = Math.max(m.premiumHigh ?? m.premium, m.premium), low = Math.min(m.premiumLow ?? m.premium, m.premium);
  const out = (rule: ExitRule, reason: string, price: number) => ({ exit: { rule, reason, price }, position: pos });
  const lossAt = (price: number) => (pos.entry - price + pos.costPerUnit) * pos.qty;
  if (m.minutes >= cfg.base.timeExit) return out("TIME", "time exit 15:15", m.premium);
  // Bar replay (premiumLow given): a resting stop fills at its level; a live check exits at the bid it saw.
  const fillAt = (level: number) => (m.premiumLow !== undefined ? level : m.premium);
  const capital = cfg.risk.capital * cfg.risk.capitalRiskStopPct;
  if (cfg.rules.capitalRiskStop && lossAt(low) >= capital) {
    return out("CAPITAL_RISK", `loss reached ${Math.round(capital)} (${cfg.risk.capitalRiskStopPct * 100}% of capital)`, fillAt(pos.entry + pos.costPerUnit - capital / pos.qty));
  }
  // Resting premium floor (stop / break-even / trailing) as of the last check, hit inside this bar. V1's gain lock is
  // not a resting order - V1 sells when a check finds the price below it (handled with the close, below).
  if (pos.floor > 0 && pos.floorRule !== "V1_GAIN_LOCK" && low <= pos.floor) return out(pos.floorRule === "NONE" ? "PREMIUM_STOP" : (pos.floorRule as ExitRule), `${labelOf(pos.floorRule)} at ${pos.floor.toFixed(2)} (entry ${pos.entry.toFixed(2)})`, fillAt(pos.floor));
  const adverse = m.indexAdverse ?? m.index;
  if (pos.side === "CE" ? adverse <= pos.indexStop : adverse >= pos.indexStop) return out("INDEX_STOP", `index ${adverse.toFixed(1)} passed the stop ${pos.indexStop}`, m.premiumAtIndexStop ?? m.premium);
  if (high >= pos.entry * (1 + cfg.base.bookGain)) return out("BOOK_PROFIT", `option up ${Math.round(cfg.base.bookGain * 100)}%`, pos.entry * (1 + cfg.base.bookGain));
  const peak = Math.max(pos.peak, high);
  const next: V2Position = { ...pos, peak, ...raiseFloor(pos, peak, cfg) };
  if (m.barClose) next.againstBars = (pos.side === "CE" ? m.barClose.close < m.barClose.sessionAverage : m.barClose.close > m.barClose.sessionAverage) ? pos.againstBars + 1 : 0;
  // The floor as raised by this check's peak, against the price now (whether the peak came before the low inside a bar is unknown).
  if (next.floor > 0 && m.premium <= next.floor) return { exit: { rule: next.floorRule === "NONE" ? "PREMIUM_STOP" : (next.floorRule as ExitRule), reason: `${labelOf(next.floorRule)} at ${next.floor.toFixed(2)} after a best of ${peak.toFixed(2)}`, price: m.premium }, position: next };
  if (cfg.rules.momentumFailureExit && next.againstBars >= e.momentumFailureBars) return { exit: { rule: "MOMENTUM_FAILURE", reason: `${next.againstBars} 5-minute closes on the wrong side of the session average`, price: m.premium }, position: next };
  if (cfg.rules.staleTimeStop && m.minutes - pos.enteredAtMin >= e.staleAfterMin && peak / pos.entry - 1 < e.staleMinGain) return { exit: { rule: "STALE", reason: `no progress in ${e.staleAfterMin} minutes (best +${((peak / pos.entry - 1) * 100).toFixed(1)}%)`, price: m.premium }, position: next };
  return { exit: null, position: next };
}

function labelOf(rule: V2Position["floorRule"]): string {
  return rule === "BREAK_EVEN" ? "cost-adjusted break-even" : rule === "TRAILING" ? "trailing stop" : rule === "V1_GAIN_LOCK" ? "V1 gain lock" : "premium stop";
}
