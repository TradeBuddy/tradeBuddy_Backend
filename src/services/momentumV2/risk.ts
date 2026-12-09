/**
 * Momentum V2 risk layer (pure, persisted by the caller as JSON). It covers:
 *  - capital-based sizing;
 *  - daily, weekly and monthly loss limits;
 *  - at most one executed trade a day, with no re-entry and no averaging (a second entry the same day is refused,
 *    filled or not);
 *  - automatic suspension into RESEARCH mode, and resumption from research results;
 *  - idempotency keys, an exit-retry schedule and reconciliation against the trades the app actually holds.
 * Executed (paper / live) and research results are kept in separate ledgers and never mixed.
 */
import type { MomentumV2Config } from "./config.js";
import type { RiskGate } from "./engine.js";

export interface LedgerTrade { id: string; date: string; net: number }

export interface RiskBook {
  version: string;
  /** Executed (paper or live) trades - the only ones that count for limits. */
  executed: LedgerTrade[];
  /** Research trades (signals followed hypothetically while suspended or in RESEARCH mode). Never mixed in. */
  research: LedgerTrade[];
  /** Entries taken per IST date, filled or not - the one-trade-a-day lock. */
  entriesByDate: Record<string, string[]>;
  /** Trades currently open. */
  open: Array<{ id: string; symbol: string }>;
  suspended: { since: string; reason: string; until: string | null; researchSince: number } | null;
}

export function emptyBook(cfg: MomentumV2Config): RiskBook {
  return { version: cfg.version, executed: [], research: [], entriesByDate: {}, open: [], suspended: null };
}

const sum = (xs: number[]) => xs.reduce((s, v) => s + v, 0);

/** Monday of the IST date's week, YYYY-MM-DD. */
export function weekOf(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

export function realized(book: RiskBook, date: string): { day: number; week: number; month: number } {
  const w = weekOf(date), m = date.slice(0, 7);
  return {
    day: sum(book.executed.filter((t) => t.date === date).map((t) => t.net)),
    week: sum(book.executed.filter((t) => weekOf(t.date) === w && t.date <= date).map((t) => t.net)),
    month: sum(book.executed.filter((t) => t.date.slice(0, 7) === m && t.date <= date).map((t) => t.net)),
  };
}

/** Everything that stops a new entry today, or marks it research-only. Pure. */
export function entryRiskBlock(book: RiskBook, date: string, symbol: string, cfg: MomentumV2Config): RiskGate {
  const hard: string[] = [], research: string[] = [];
  const r = cfg.risk, cap = r.capital;
  // One position at a time (no averaging); with the one-trade-a-day rule off (research comparisons only) per index, as V1.
  if (book.open.some((o) => cfg.rules.oneTradePerDay || o.symbol === symbol)) hard.push("a momentum trade is still open - no averaging, no second position");
  if (cfg.rules.oneTradePerDay && (book.entriesByDate[date]?.length ?? 0) >= r.maxTradesPerDay) hard.push(`already ${book.entriesByDate[date].length} entry today (max ${r.maxTradesPerDay}) - no re-entry`);
  if (r.reentryPolicy === "NO_REENTRY_AFTER_LOSS" && book.executed.some((t) => t.date === date && t.net < 0)) hard.push("prior trade today closed at a loss - no re-entry after losing trade");
  if (cfg.rules.lossLimits) {
    const pnl = realized(book, date);
    if (-pnl.day >= r.dailyLossPct * cap) hard.push(`daily loss limit: ${Math.round(-pnl.day)} >= ${Math.round(r.dailyLossPct * cap)}`);
    if (-pnl.week >= r.weeklyLossPct * cap) hard.push(`weekly loss limit: ${Math.round(-pnl.week)} >= ${Math.round(r.weeklyLossPct * cap)}`);
    if (-pnl.month >= r.monthlyLossPct * cap) hard.push(`monthly loss limit: ${Math.round(-pnl.month)} >= ${Math.round(r.monthlyLossPct * cap)}`);
  }
  if (cfg.mode === "RESEARCH" || cfg.mode === "OFF") research.push(`${cfg.mode} mode - research trade only`);
  if (cfg.rules.suspension && book.suspended && (book.suspended.until === null || date < book.suspended.until)) research.push(`suspended since ${book.suspended.since}: ${book.suspended.reason} - research only`);
  return { blocked: hard.length > 0, researchOnly: research.length > 0, reasons: [...hard, ...research] };
}

/** Lots to buy: the risk budget over the loss at the premium stop, capped; 0 = can't afford within the budget. */
export function lotsFor(premium: number, lotSize: number, chargesPerLot: number, cfg: MomentumV2Config): { lots: number; reason: string } {
  const perLot = premium * lotSize * cfg.exits.premiumStop + chargesPerLot;
  const budget = cfg.risk.capital * cfg.risk.riskPerTradePct;
  const lots = Math.min(cfg.risk.maxLotsPerTrade, Math.floor(budget / perLot));
  return lots >= 1
    ? { lots, reason: `${lots} lot(s): ${Math.round(perLot)} at risk per lot, budget ${Math.round(budget)}` }
    : { lots: 0, reason: `1 lot risks ${Math.round(perLot)} at the ${cfg.exits.premiumStop * 100}% premium stop - over the ${Math.round(budget)} budget (${cfg.risk.riskPerTradePct * 100}% of ${cfg.risk.capital})` };
}

/** Record an entry (filled or not) - from here the day is used. Idempotent per id. */
export function recordEntry(book: RiskBook, date: string, id: string, symbol: string, filled: boolean): RiskBook {
  const ids = book.entriesByDate[date] ?? [];
  if (ids.includes(id)) return book;
  return { ...book, entriesByDate: { ...book.entriesByDate, [date]: [...ids, id] }, open: filled ? [...book.open, { id, symbol }] : book.open };
}

/** Record a closed executed trade and apply the suspension rules. Idempotent per id. */
export function recordExecutedClose(book: RiskBook, trade: LedgerTrade, cfg: MomentumV2Config): RiskBook {
  if (book.executed.some((t) => t.id === trade.id)) return { ...book, open: book.open.filter((o) => o.id !== trade.id) };
  const next: RiskBook = { ...book, executed: [...book.executed, trade], open: book.open.filter((o) => o.id !== trade.id) };
  if (!cfg.rules.suspension || next.suspended) return next;
  const s = cfg.suspension;
  const tail = [...next.executed].reverse();
  const streak = tail.findIndex((t) => t.net >= 0);
  const losses = streak === -1 ? tail.length : streak;
  const window = next.executed.slice(-s.rollingTrades);
  const won = sum(window.filter((t) => t.net > 0).map((t) => t.net)), lost = -sum(window.filter((t) => t.net < 0).map((t) => t.net));
  const pnl = realized(next, trade.date);
  let reason: string | null = null, until: string | null = null;
  if (cfg.rules.lossLimits && -pnl.month >= cfg.risk.monthlyLossPct * cfg.risk.capital) {
    reason = `monthly loss limit hit (${Math.round(-pnl.month)})`;
    const d = new Date(`${trade.date.slice(0, 7)}-01T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() + 1);
    until = d.toISOString().slice(0, 10);
  } else if (losses >= s.consecutiveLosses) reason = `${losses} losing trades in a row`;
  else if (window.length >= s.rollingTrades && lost > 0 && won / lost < s.rollingMinProfitFactor) reason = `profit factor ${(won / lost).toFixed(2)} over the last ${s.rollingTrades} trades (< ${s.rollingMinProfitFactor})`;
  return reason ? { ...next, suspended: { since: trade.date, reason, until, researchSince: next.research.length } } : next;
}

/** Record a research trade; resumes executed trading once research results recover. Idempotent per id. */
export function recordResearchClose(book: RiskBook, trade: LedgerTrade, cfg: MomentumV2Config): RiskBook {
  if (book.research.some((t) => t.id === trade.id)) return book;
  const next: RiskBook = { ...book, research: [...book.research, trade] };
  const s = next.suspended;
  if (!s) return next;
  if (s.until !== null) return trade.date >= s.until ? { ...next, suspended: null } : next;
  const since = next.research.slice(s.researchSince);
  const last = since.slice(-cfg.suspension.resumeAfterResearchTrades);
  return last.length >= cfg.suspension.resumeAfterResearchTrades && sum(last.map((t) => t.net)) > cfg.suspension.resumeMinResearchNet ? { ...next, suspended: null } : next;
}

/** A month-based suspension ends on its date even without research trades. */
export function expireSuspension(book: RiskBook, date: string): RiskBook {
  return book.suspended?.until && date >= book.suspended.until ? { ...book, suspended: null } : book;
}

// ---- execution safety ----------------------------------------------------------------------------------------------

/** One entry decision per version, config, day, index and checkpoint - a retried or duplicated pass can't buy twice. */
export function entryKey(input: { version: string; configHash: string; date: string; symbol: string; checkpoint: number }): string {
  return `MV2:${input.version}:${input.configHash}:${input.date}:${input.symbol}:${input.checkpoint}`;
}

/** When to try a failed exit again (null = escalate: alert the admin, keep the position flagged). */
export function exitRetryAt(attempt: number, failedAt: number, cfg: MomentumV2Config): number | null {
  const d = cfg.execution.exitRetryDelaysMs[attempt];
  return d === undefined ? null : failedAt + d;
}

/** Differences between what the engine thinks is open and what the app holds. */
export function reconcile(book: RiskBook, heldOpenIds: string[]): { missingInApp: string[]; unknownInBook: string[] } {
  const held = new Set(heldOpenIds), mine = new Set(book.open.map((o) => o.id));
  return { missingInApp: [...mine].filter((id) => !held.has(id)), unknownInBook: heldOpenIds.filter((id) => !mine.has(id)) };
}
