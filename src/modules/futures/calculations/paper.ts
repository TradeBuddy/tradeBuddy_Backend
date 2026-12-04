import { roundMoney } from "./core.js";
import type { PaperConfig } from "../configurations/paper.config.js";

/**
 * Futures paper-trading core (spec Part K). Pure functions - the service persists their results.
 *
 * Accounting (no double counting): an open position's P&L is measured from `settlementRef` - the entry price, then
 * each daily settlement price. A daily settlement moves d x (settle - ref) x qty into cash and resets ref; closing
 * moves only the final d x (exit - ref) x qty. Total gross P&L = settled + final. Charges are separate ledger lines.
 */

export type Direction = "LONG" | "SHORT";
export type Side = "BUY" | "SELL";

export interface DepthLevel {
  price: number;
  quantity: number;
}

export interface Fill {
  /** Whole lots only - futures can't trade part of a lot. */
  filledQty: number;
  avgPrice: number | null;
  levels: number;
  /** Quantity asked for that couldn't be filled from the visible book. */
  unfilledQty: number;
}

/**
 * Fills against the visible book: a BUY takes asks from the best up, a SELL takes bids from the best down, honouring an
 * optional limit. The filled quantity is rounded DOWN to whole lots; the rest is unfilled (cancelled by the caller).
 */
export function fillFromDepth(side: Side, quantity: number, lotSize: number, book: { bids: DepthLevel[]; asks: DepthLevel[] }, limitPrice: number | null = null): Fill {
  const levels = (side === "BUY" ? [...book.asks].sort((a, b) => a.price - b.price) : [...book.bids].sort((a, b) => b.price - a.price))
    .filter((l) => l.price > 0 && l.quantity > 0)
    .filter((l) => limitPrice === null || (side === "BUY" ? l.price <= limitPrice : l.price >= limitPrice));
  let remaining = quantity;
  let notional = 0;
  let used = 0;
  const taken: Array<{ price: number; qty: number }> = [];
  for (const level of levels) {
    if (remaining <= 0) break;
    const qty = Math.min(remaining, level.quantity);
    taken.push({ price: level.price, qty });
    remaining -= qty;
    used++;
  }
  const available = quantity - remaining;
  const filledQty = Math.floor(available / lotSize) * lotSize;
  // Take the whole-lot quantity from the best levels first.
  let left = filledQty;
  for (const t of taken) {
    const q = Math.min(left, t.qty);
    notional += q * t.price;
    left -= q;
  }
  return { filledQty, avgPrice: filledQty > 0 ? notional / filledQty : null, levels: used, unfilledQty: quantity - filledQty };
}

export const sign = (d: Direction) => (d === "LONG" ? 1 : -1);
export const entrySide = (d: Direction): Side => (d === "LONG" ? "BUY" : "SELL");
export const exitSide = (d: Direction): Side => (d === "LONG" ? "SELL" : "BUY");

/** The price a position could be closed at now: the bid for a long, the ask for a short. */
export function executableExit(d: Direction, quote: { bid: number | null; ask: number | null }): number | null {
  return d === "LONG" ? quote.bid : quote.ask;
}

/** Open P&L since the last settlement (entry for a new position). */
export function openPnl(d: Direction, mark: number, settlementRef: number, quantity: number): number {
  return sign(d) * (mark - settlementRef) * quantity;
}

export function estimatedMargin(price: number, quantity: number, segment: "INDEX" | "STOCK", cfg: PaperConfig): number {
  return roundMoney((price * quantity * cfg.marginPercent[segment]) / 100);
}

export interface OpenPositionView {
  direction: Direction;
  quantity: number;
  settlementRef: number;
  blockedMargin: number;
  /** Executable exit price, or null when there's no quote. */
  mark: number | null;
  notionalPrice: number;
}

export interface AccountView {
  cash: number;
  unrealized: number;
  equity: number;
  blockedMargin: number;
  available: number;
  grossNotional: number;
  marginUtilisationPct: number;
  /** Positions with no executable price: their open P&L isn't counted (shown as unknown, not as zero gain). */
  unpricedPositions: number;
}

export function accountView(cash: number, positions: OpenPositionView[]): AccountView {
  let unrealized = 0;
  let blocked = 0;
  let notional = 0;
  let unpriced = 0;
  for (const p of positions) {
    blocked += p.blockedMargin;
    notional += p.notionalPrice * p.quantity;
    if (p.mark === null) unpriced++;
    else unrealized += openPnl(p.direction, p.mark, p.settlementRef, p.quantity);
  }
  const equity = cash + unrealized;
  return {
    cash: roundMoney(cash),
    unrealized: roundMoney(unrealized),
    equity: roundMoney(equity),
    blockedMargin: roundMoney(blocked),
    available: roundMoney(equity - blocked),
    grossNotional: roundMoney(notional),
    marginUtilisationPct: equity > 0 ? (100 * blocked) / equity : 100,
    unpricedPositions: unpriced,
  };
}

export interface Check {
  check: string;
  passed: boolean;
  detail: string;
}

export interface EntryCheckInput {
  direction: Direction;
  lots: number;
  lotSize: number;
  segment: "INDEX" | "STOCK";
  entryPrice: number;
  stopLoss: number | null;
  target: number | null;
  quoteFresh: boolean;
  marketOpen: boolean;
  tradingDaysToExpiry: number;
  account: AccountView;
  openPositions: number;
  /** Realised + unrealised P&L since today's start (negative = loss). */
  todayPnl: number;
  entryCharges: number;
  cfg: PaperConfig;
  /** V6 controls - each check runs only when its input is given. */
  instrument?: string;
  sector?: string | null;
  openExposure?: Array<{ instrument: string; sector: string | null; direction: Direction }>;
  /** Other orders for the same instrument + side inside the duplicate window. */
  recentSameOrders?: number;
  /** Realised + unrealised P&L this week (Mon-Sun IST; negative = loss). */
  weekPnl?: number;
  startingCapital?: number;
  /** The signal's strategy and style when the order follows a radar signal. */
  strategy?: { id: string; profile: string } | null;
}

/** Spec §27/§31 pre-trade checks. Every one must pass; limits are never relaxed automatically. */
export function entryChecks(i: EntryCheckInput): { checks: Check[]; requiredMargin: number; plannedRisk: number | null } {
  const qty = i.lots * i.lotSize;
  const d = sign(i.direction);
  const c: Check[] = [];
  const add = (check: string, passed: boolean, detail: string) => c.push({ check, passed, detail });
  const margin = estimatedMargin(i.entryPrice, qty, i.segment, i.cfg);
  const stopOk = i.stopLoss !== null && d * (i.entryPrice - i.stopLoss) > 0;
  const plannedRisk = stopOk ? roundMoney(Math.abs(i.entryPrice - (i.stopLoss as number)) * qty + i.entryCharges * 2) : null;
  const equity = i.account.equity;

  add("Stop-loss", stopOk, i.stopLoss === null ? "A stop-loss is required for every futures paper entry" : stopOk ? `${i.stopLoss} is on the protective side` : `Stop ${i.stopLoss} must be ${i.direction === "LONG" ? "below" : "above"} the entry ${i.entryPrice}`);
  if (i.target !== null) add("Target", d * (i.target - i.entryPrice) > 0, `Target ${i.target} must be ${i.direction === "LONG" ? "above" : "below"} the entry`);
  add("Market open", i.marketOpen, i.marketOpen ? "open" : "the market is closed");
  add("Fresh quote", i.quoteFresh, i.quoteFresh ? "fresh" : "the futures quote is stale");
  add("Expiry", i.tradingDaysToExpiry > 0 || i.cfg.allowExpiryDayEntry, i.tradingDaysToExpiry === 0 ? "expiry day - no new entries" : `${i.tradingDaysToExpiry} trading days to expiry`);
  add("Lots per trade", i.lots >= 1 && i.lots <= i.cfg.maximumLotsPerTrade, `${i.lots} lot(s), max ${i.cfg.maximumLotsPerTrade}`);
  add("Open positions", i.openPositions < i.cfg.maximumOpenPositions, `${i.openPositions} open, max ${i.cfg.maximumOpenPositions}`);
  add("Available margin", i.account.available >= margin + i.entryCharges, `needs ≈₹${margin.toFixed(0)} (estimate, ${i.cfg.marginPercent[i.segment]}% of notional) + charges; available ₹${i.account.available.toFixed(0)}`);
  const utilisation = equity > 0 ? (100 * (i.account.blockedMargin + margin)) / equity : 100;
  add("Margin utilisation", utilisation <= i.cfg.maximumMarginUtilisationPct, `${utilisation.toFixed(1)}% after this order, max ${i.cfg.maximumMarginUtilisationPct}%`);
  const leverage = equity > 0 ? (i.account.grossNotional + i.entryPrice * qty) / equity : Infinity;
  add("Leverage", leverage <= i.cfg.maximumGrossNotionalLeverage, `${leverage.toFixed(2)}x gross notional after this order, max ${i.cfg.maximumGrossNotionalLeverage}x`);
  const budget = (equity * i.cfg.riskPerTradePct) / 100;
  add("Risk per trade", plannedRisk !== null && plannedRisk <= budget, plannedRisk === null ? "needs a valid stop" : `planned risk ₹${plannedRisk.toFixed(0)} vs budget ₹${budget.toFixed(0)} (${i.cfg.riskPerTradePct}% of equity)`);
  const lossLimit = (equity * i.cfg.maximumDailyLossPct) / 100;
  add("Daily loss limit", i.todayPnl > -lossLimit, `today ₹${i.todayPnl.toFixed(0)}, limit -₹${lossLimit.toFixed(0)}`);
  if (typeof i.weekPnl === "number") {
    const weekLimit = (equity * i.cfg.maximumWeeklyLossPct) / 100;
    add("Weekly loss limit", i.weekPnl > -weekLimit, `this week ₹${i.weekPnl.toFixed(0)}, limit -₹${weekLimit.toFixed(0)}`);
  }
  if (typeof i.startingCapital === "number" && i.startingCapital > 0) {
    const dd = (100 * (i.startingCapital - equity)) / i.startingCapital;
    add("Drawdown kill switch", dd < i.cfg.maximumDrawdownPct, `equity ${dd > 0 ? dd.toFixed(1) + "% below" : "at or above"} the starting capital, limit ${i.cfg.maximumDrawdownPct}%`);
  }
  if (i.instrument && i.openExposure) {
    const same = i.openExposure.filter((x) => x.instrument === i.instrument).length;
    add("One position per instrument", same < i.cfg.maximumPositionsPerInstrument, `${same} open in ${i.instrument}, max ${i.cfg.maximumPositionsPerInstrument}`);
    if (i.sector) {
      const sameSector = i.openExposure.filter((x) => x.sector === i.sector && x.direction === i.direction).length;
      add("Sector exposure", sameSector < i.cfg.maximumPositionsPerSectorDirection, `${sameSector} open ${i.direction} in ${i.sector}, max ${i.cfg.maximumPositionsPerSectorDirection}`);
    }
  }
  if (typeof i.recentSameOrders === "number" && i.cfg.duplicateOrderWindowSeconds > 0)
    add("Duplicate order", i.recentSameOrders === 0, i.recentSameOrders === 0 ? "no repeat order" : `${i.recentSameOrders} order(s) for the same contract and side in the last ${i.cfg.duplicateOrderWindowSeconds}s`);
  if (i.strategy) {
    const suspended = i.cfg.suspendedStrategies.includes(i.strategy.id) || i.cfg.suspendedStrategies.includes(`${i.strategy.id}:${i.strategy.profile}`);
    add("Strategy not suspended", !suspended, suspended ? `${i.strategy.id} (${i.strategy.profile}) is suspended` : `${i.strategy.id} allowed`);
  }
  return { checks: c, requiredMargin: margin, plannedRisk };
}

/**
 * Resting stop / target orders over one-minute bars that the monitor did not see live (e.g. the backend was down or the
 * position was carried overnight). First bar wins; a bar that OPENS beyond the stop (or target) fills at that open - a gap;
 * a bar that touches both inside its range is counted as the stop (conservative). Bars must be in time order.
 */
export function restingExit(d: Direction, stop: number, target: number | null, bars: Array<{ time: number; open: number; high: number; low: number }>):
  { reason: "STOP" | "TARGET"; price: number; time: number; gapped: boolean } | null {
  const s = sign(d);
  for (const b of bars) {
    if (s * (b.open - stop) <= 0) return { reason: "STOP", price: b.open, time: b.time, gapped: true };
    if (target !== null && s * (b.open - target) >= 0) return { reason: "TARGET", price: b.open, time: b.time, gapped: true };
    if (s > 0 ? b.low <= stop : b.high >= stop) return { reason: "STOP", price: stop, time: b.time, gapped: false };
    if (target !== null && (s > 0 ? b.high >= target : b.low <= target)) return { reason: "TARGET", price: target, time: b.time, gapped: false };
  }
  return null;
}

/** Whether a paper position must be squared off now as an Intraday position. */
export function intradaySquareOffDue(i: { style: string | null; unlinkedAsIntraday: boolean; openedIstDate: string; todayIstDate: string; nowIstMinutes: number; squareOffMinutes: number }):
  { due: boolean; reason: string | null } {
  const intraday = i.style === "INTRADAY" || (i.style === null && i.unlinkedAsIntraday);
  if (!intraday) return { due: false, reason: null };
  if (i.openedIstDate < i.todayIstDate) return { due: true, reason: "INTRADAY SQUARE-OFF (carried past the session)" };
  if (i.nowIstMinutes >= i.squareOffMinutes) return { due: true, reason: "INTRADAY SQUARE-OFF" };
  return { due: false, reason: null };
}

/**
 * Whether the stop or target has been reached, judged on the executable exit price (bid for a long, ask for a short).
 * The exit happens at that executable price - which can be worse than the stop after a gap.
 */
export function protectiveExit(d: Direction, stop: number, target: number | null, quote: { bid: number | null; ask: number | null }): { reason: "STOP" | "TARGET"; price: number } | null {
  const px = executableExit(d, quote);
  if (px === null) return null;
  const s = sign(d);
  if (s * (px - stop) <= 0) return { reason: "STOP", price: px };
  if (target !== null && s * (px - target) >= 0) return { reason: "TARGET", price: px };
  return null;
}
