import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { istDateKey } from "../utils/marketHours.js";
import { logger } from "../utils/logger.js";
import { loadCompletedDailyBars } from "./backtest.service.js";
import { LAYOUT, type LegSpec } from "./backtestStrategies.js";
import { sessionFor } from "./exchangeCalendar.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import * as marketService from "./market.service.js";
import { getOptionChain } from "./optionChain.service.js";
import { PLAYBOOK, playbookFor, playbookOn, type ActiveRule, type PlaybookRule } from "./strategyPlaybook.js";
import { todayNetPnl, type BookQuote, type TodayLeg } from "./todayGate.js";

/**
 * Live paper record of the tested option setups (strategyPlaybook.ts), and the "ready for real money" answer it gives.
 *
 * Every tracked underlying whose tested conditions hold is entered on paper once a day from 09:45 IST (the research's
 * entry time), 1 lot, at the executable price (ask for a buy, bid for a sell), with the research's own strikes, and
 * closed from 15:20 IST on its exit day at the bid / ask, after charges. Nothing is picked by hand and losers are never
 * dropped: a trade that could not be priced by expiry is settled at the expiry-day closing price.
 *
 * It places no orders and does not change any signal. READY_FOR_REAL_MONEY needs MIN_TRADES finished trades entered on at
 * least MIN_DAYS different days (one day's trades move together, so they are not separate proof), a net profit and a
 * profit factor of MIN_PROFIT_FACTOR. Passing lowers the risk; it does not promise profit.
 *
 * Kept in a small file (storage/playbook-paper.json), so it survives restarts without a database change.
 */
export const MIN_TRADES = 30;
export const MIN_DAYS = 10;
export const MIN_PROFIT_FACTOR = 1.3;
const ENTRY_FROM = 9 * 60 + 45;
/** Until here only the exact tested strikes are used; afterwards the nearest strikes that have a live quote. */
const EXACT_STRIKES_UNTIL = 10 * 60;
const ENTRY_UNTIL = 10 * 60 + 15;
const EXIT_SUBSCRIBE_FROM = 15 * 60 + 10;
const EXIT_FROM = 15 * 60 + 20;
const QUOTE_MAX_AGE_MS = 60_000;
const FILE = path.resolve("storage/playbook-paper.json");

export interface PaperLeg extends TodayLeg { optionType: "CE" | "PE"; strike: number }
export interface PaperTrade {
  id: string; ruleId: string; symbol: string; strategy: string; expiry: string;
  entryDay: string; entryAt: string; exitDay: string; spot: number; legs: PaperLeg[];
  status: "OPEN" | "CLOSED"; exitAt: string | null; netPnl: number | null; exitNote: "ON_TIME" | "LATE" | "EXPIRY_CLOSE" | null;
}
export interface ChainStrike { strike: number; optionType: "CE" | "PE"; key: string; bid: number | null; ask: number | null; ageMs: number | null; lotSize: number }

const istMinutes = (now: number) => Math.floor(((now + 19_800_000) % 86_400_000) / 60_000);
const good = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const quoted = (c: ChainStrike) => good(c.bid) && good(c.ask) && c.ask >= c.bid && c.ageMs !== null && c.ageMs <= QUOTE_MAX_AGE_MS;

/** The research's strikes for a rule on a live chain, entered at executable prices. Null = can't be entered (yet). Pure. */
export function paperLegs(rule: Pick<ActiveRule, "strategy" | "sigmaPct">, spot: number, chain: ChainStrike[], quotedOnly: boolean): PaperLeg[] | null {
  const layout = LAYOUT[rule.strategy] as LegSpec[] | undefined;
  if (!layout || !(spot > 0) || !(rule.sigmaPct > 0)) return null;
  const sigma = rule.sigmaPct * spot;
  const legs: PaperLeg[] = [];
  for (const spec of layout) {
    const list = chain.filter((c) => c.optionType === spec.optionType && c.lotSize > 0 && (!quotedOnly || quoted(c))).sort((a, b) => a.strike - b.strike);
    if (!list.length) return null;
    const target = spot + spec.at * sigma;
    const pick = list.reduce((b, c) => (Math.abs(c.strike - target) < Math.abs(b.strike - target) ? c : b), list[0]);
    const step = list.slice(1).reduce((m, c, i) => Math.min(m, c.strike - list[i].strike), Infinity);
    if (Math.abs(pick.strike - target) > Math.max(Number.isFinite(step) ? step * 1.01 : 0, 0.25 * sigma)) return null;
    if (!quoted(pick)) return null;
    legs.push({ key: pick.key, action: spec.action as "BUY" | "SELL", entry: (spec.action === "BUY" ? pick.ask : pick.bid) as number, lotSize: pick.lotSize, product: "OPTION", exchange: pick.key.startsWith("BSE") ? "BSE" : "NSE", optionType: spec.optionType as "CE" | "PE", strike: pick.strike });
  }
  // Strikes must keep the structure's order (a spread must not collapse into one strike).
  for (let i = 0; i < layout.length; i++) for (let j = 0; j < i; j++) {
    if (layout[i].optionType === layout[j].optionType && Math.sign(layout[i].at - layout[j].at) !== Math.sign(legs[i].strike - legs[j].strike)) return null;
  }
  return legs;
}

export interface RuleRecord {
  id: string; name: string; tradeType: string; exit: string; state: "PAPER_TESTING" | "READY_FOR_REAL_MONEY" | "FAILED_PAPER_TEST";
  finished: number; open: number; wins: number; days: number; netPnl: number; profitFactor: number | null; label: string;
}
const NAMES: Record<string, string> = { BULL_PUT_SPREAD: "Bull Put Spread", BEAR_PUT_SPREAD: "Bear Put Spread", LONG_PUT: "PE buy" };
const TYPES: Record<string, string> = { SCALPER: "Scalper", INTRADAY_TRADER: "Intraday", OPTIONS_TRADER: "Options Trader", SWING_TRADER: "Swing", SHORT_TERM_INVESTOR: "Short-Term" };
const TREND: Record<string, string> = { BULL: "rising", BEAR: "falling", SIDEWAYS: "sideways" };

/** One rule's live paper record and whether it may be used with real money. Pure. */
export function ruleRecord(rule: PlaybookRule, trades: PaperTrade[]): RuleRecord {
  const own = trades.filter((t) => t.ruleId === rule.id);
  const pnl = own.filter((t) => t.status === "CLOSED" && t.netPnl !== null);
  const won = pnl.reduce((a, t) => a + Math.max(0, t.netPnl!), 0);
  const lost = -pnl.reduce((a, t) => a + Math.min(0, t.netPnl!), 0);
  const netPnl = Math.round(won - lost);
  const days = new Set(pnl.map((t) => t.entryDay)).size;
  const enough = pnl.length >= MIN_TRADES && days >= MIN_DAYS;
  const passed = enough && netPnl > 0 && (lost === 0 || won / lost >= MIN_PROFIT_FACTOR);
  const state = !enough ? "PAPER_TESTING" : passed ? "READY_FOR_REAL_MONEY" : "FAILED_PAPER_TEST";
  const progress = `${pnl.length}/${MIN_TRADES} paper trades, ${days}/${MIN_DAYS} days`;
  return {
    id: rule.id,
    name: `${rule.scope === "INDEX" ? "Index" : "Stock"} ${NAMES[rule.strategy] ?? rule.strategy} - ${TREND[rule.trend]} market, ${rule.minDays}-${rule.maxDays} days to expiry`,
    tradeType: rule.traderTypes.map((t) => TYPES[t] ?? t).join(", "),
    exit: rule.exit,
    state, finished: pnl.length, open: own.filter((t) => t.status === "OPEN").length, wins: pnl.filter((t) => t.netPnl! > 0).length, days, netPnl,
    profitFactor: lost > 0 ? Math.round((won / lost) * 100) / 100 : null,
    label: state === "READY_FOR_REAL_MONEY" ? "Passed the live paper test - profit is still not guaranteed" : state === "FAILED_PAPER_TEST" ? "Failed the live paper test - do not use real money" : `Not for real money yet - ${progress}`,
  };
}

let trades: PaperTrade[] | null = null;
function load(): PaperTrade[] {
  if (trades) return trades;
  // An unreadable file throws: starting again from nothing would silently drop the record.
  return (trades = existsSync(FILE) ? (JSON.parse(readFileSync(FILE, "utf8")) as PaperTrade[]) : []);
}
function save(): void {
  mkdirSync(path.dirname(FILE), { recursive: true });
  writeFileSync(`${FILE}.tmp`, JSON.stringify(trades, null, 1));
  renameSync(`${FILE}.tmp`, FILE);
}
function recordsOrNone(): PaperTrade[] {
  try { return load(); } catch (err) { logger.error({ err }, "Playbook paper record unreadable - every setup stays not ready for real money"); return []; }
}

export function realMoneyView(): { on: boolean; anyReady: boolean; rules: RuleRecord[]; openTrades: PaperTrade[]; rule: string } {
  const all = recordsOrNone();
  const rules = PLAYBOOK.map((r) => ruleRecord(r, all));
  return {
    on: playbookOn(), anyReady: rules.some((r) => r.state === "READY_FOR_REAL_MONEY"), rules, openTrades: all.filter((t) => t.status === "OPEN"),
    rule: `Needs ${MIN_TRADES} finished paper trades on ${MIN_DAYS} different days, a net profit, and ₹${MIN_PROFIT_FACTOR} won for every ₹1 lost, after charges.`,
  };
}

const liveQuote = (now: number) => (key: string): BookQuote | null => {
  const tick = marketService.getCurrentTick(key);
  return tick && now - tick.capturedAt.getTime() <= QUOTE_MAX_AGE_MS ? { bid: tick.bid, ask: tick.ask } : null;
};

async function enter(day: string, now: number): Promise<boolean> {
  const all = load();
  let changed = false;
  for (const instrument of await instrumentRepository.findTrackedUnderlyings()) {
    if (!["INDEX", "EQUITY"].includes(String(instrument.instrumentType))) continue;
    const symbol = instrument.symbol;
    for (const rule of await playbookFor(symbol, null, now)) try {
      const id = `${day}|${rule.id}|${symbol}`;
      if (all.some((t) => t.id === id)) continue;
      const chain = await getOptionChain({ underlyingSymbol: symbol, expiry: rule.expiry });
      const spot = marketService.getCurrentTick(instrument.instrumentKey);
      if (!spot || now - spot.capturedAt.getTime() > QUOTE_MAX_AGE_MS) continue;
      const strikes: ChainStrike[] = chain.rows.flatMap((row) => ([["CE", row.call], ["PE", row.put]] as const).flatMap(([optionType, leg]) => {
        if (!leg) return [];
        const tick = marketService.getCurrentTick(leg.instrumentKey);
        return [{ strike: row.strike, optionType, key: leg.instrumentKey, bid: tick?.bid ?? null, ask: tick?.ask ?? null, ageMs: tick ? now - tick.capturedAt.getTime() : null, lotSize: leg.lotSize ?? 0 }];
      }));
      const legs = paperLegs(rule, spot.ltp, strikes, istMinutes(now) >= EXACT_STRIKES_UNTIL);
      if (!legs) continue;
      all.push({ id, ruleId: rule.id, symbol, strategy: rule.strategy, expiry: rule.expiry, entryDay: day, entryAt: new Date(now).toISOString(), exitDay: rule.exitDay, spot: spot.ltp, legs, status: "OPEN", exitAt: null, netPnl: null, exitNote: null });
      changed = true;
      logger.info({ id, legs: legs.map((l) => `${l.action} ${l.strike} ${l.optionType} @ ${l.entry}`) }, "Playbook paper trade opened (no order placed)");
    } catch (err) {
      logger.warn({ err, symbol, rule: rule.id }, "Playbook paper entry failed - retried on the next pass");
    }
  }
  return changed;
}

async function exit(day: string, now: number): Promise<boolean> {
  const minutes = istMinutes(now);
  let changed = false;
  for (const t of load()) try {
    if (t.status !== "OPEN" || t.exitDay > day) continue;
    const close = (netPnl: number, exitNote: PaperTrade["exitNote"]) => {
      Object.assign(t, { status: "CLOSED", exitAt: new Date(now).toISOString(), netPnl, exitNote });
      changed = true;
      logger.info({ id: t.id, netPnl, exitNote }, "Playbook paper trade closed");
    };
    if (day > t.expiry) {
      const { bars } = await loadCompletedDailyBars(t.symbol, new Date(Date.parse(t.expiry) - 5 * 86_400_000), new Date(now));
      const bar = bars.find((b) => b.date === t.expiry);
      if (!bar) continue;
      const value = new Map(t.legs.map((l) => [l.key, Math.max(0.05, l.optionType === "CE" ? bar.close - l.strike : l.strike - bar.close)]));
      const net = todayNetPnl(t.legs, (key) => ({ bid: value.get(key)!, ask: value.get(key)! }), day);
      if (net !== null) close(net, "EXPIRY_CLOSE");
      continue;
    }
    // Late = the exit day was an unlisted holiday or the server was down: still the close, on the next session.
    const late = day > t.exitDay;
    if (minutes < EXIT_SUBSCRIBE_FROM) continue;
    marketService.ensureSubscribed(t.legs.map((l) => l.key));
    if (minutes < EXIT_FROM) continue;
    const net = todayNetPnl(t.legs, liveQuote(now), day);
    if (net !== null) close(net, late ? "LATE" : "ON_TIME");
  } catch (err) {
    logger.warn({ err, id: t.id }, "Playbook paper exit failed - retried on the next pass");
  }
  return changed;
}

let running = false;
export async function playbookPaperTick(now = Date.now()): Promise<void> {
  if (running || !playbookOn()) return;
  const day = istDateKey(new Date(now));
  const session = sessionFor(day);
  const minutes = istMinutes(now);
  if (!session || minutes < session.open || minutes >= session.close) return;
  running = true;
  try {
    const closed = await exit(day, now);
    if (closed) save();
    if (minutes >= ENTRY_FROM && minutes < ENTRY_UNTIL && (await enter(day, now))) save();
  } catch (err) {
    logger.warn({ err }, "Playbook paper pass failed");
  } finally {
    running = false;
  }
}

export function startPlaybookPaper(): () => void {
  const timer = setInterval(() => void playbookPaperTick(), 60_000);
  return () => clearInterval(timer);
}
