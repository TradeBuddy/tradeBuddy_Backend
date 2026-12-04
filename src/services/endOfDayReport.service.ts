import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { TrackedTrade } from "@prisma/client";
import { getPnlDashboard } from "./trackedTrade.service.js";
import * as trackedTradeRepository from "../repositories/trackedTrade.repository.js";
import { alertPrefsFor } from "./lockedTradeRules.js";
import * as userRepository from "../repositories/user.repository.js";
import * as snapshotRepository from "../repositories/opportunitySnapshot.repository.js";
import type { AlertPrefs } from "./lockedTradeRules.js";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";

/**
 * End-of-day report (spec §11). Read-only: it reconciles and formats the day's
 * recorded activity, it never trades. The assembler is pure and enforces the
 * spec's honest invariants - realized P&L (closed trades) is never mixed with
 * unrealized (open positions), locked-but-unentered ideas are not P&L, and a
 * paper / un-broker-reconciled run is always flagged as provisional.
 */

export type ExecutionMode = "BACKTEST" | "PAPER" | "LIVE";

export interface EodLegRow {
  action: string;
  optionType: string;
  strike: number | null;
  expiry: string | null;
  /** Per-unit price paid / received at entry (the recorded fill, else the lock price). */
  entryPrice: number | null;
  /** Per-unit price at the day's last exit; null while open. */
  exitPrice: number | null;
}

export interface EodTradeRow {
  tradeId: string;
  underlyingSymbol: string;
  strategy: string;
  state: "OPEN" | "CLOSED";
  /** Realized net for a closed trade; null while open (unrealized belongs in `unrealizedPnl`). */
  realizedNet: number | null;
  unrealizedPnl: number | null;
  exitReason: string | null;
  // --- detail (absent on rows built without the trade record) ---
  /** STRATEGY / LEG / STOCK, and for a LEG the strategy or experiment it came from. */
  lockKind?: string;
  source?: string | null;
  expiry?: string | null;
  enteredAt?: string | null;
  /** The day's last exit; null while open. */
  exitedAt?: string | null;
  holdMinutes?: number | null;
  lots?: number;
  lotSize?: number;
  /** Units traded (lots x lot size). */
  quantity?: number;
  entryType?: "DEBIT" | "CREDIT" | null;
  /** Premium paid (DEBIT) or received (CREDIT) for all lots, ₹. */
  premium?: number | null;
  /** Capital the trade tied up: margin / capital at lock, else premium paid (DEBIT) or max loss (CREDIT), ₹. */
  capitalUsed?: number | null;
  maxLoss?: number | null;
  maxProfit?: number | null;
  /** Today's exits: before and after charges. */
  grossPnl?: number | null;
  charges?: number | null;
  /** Net P&L (realized, or unrealized while open) as % of capital used. */
  returnPercent?: number | null;
  /** Best / worst P&L seen while held. */
  peakPnl?: number | null;
  troughPnl?: number | null;
  spotAtEntry?: number | null;
  /** Why it was bought: the experiment rule, entry trigger or prediction at lock. */
  entryReason?: string | null;
  score?: number | null;
  confidence?: string | null;
  legs?: EodLegRow[];
}

export interface EodBreakdownRow {
  key: string;
  trades: number;
  wins: number;
  netPnl: number;
}

export interface EodPerformance {
  /** Trades bought this day. */
  entries: number;
  capitalUsed: number;
  grossPnl: number;
  charges: number;
  netPnl: number;
  /** Net realized / capital used by the closed trades, %. */
  returnOnCapitalPercent: number | null;
  winRatePercent: number | null;
  averageWin: number | null;
  averageLoss: number | null;
  /** Sum of wins / sum of losses; null without both. */
  profitFactor: number | null;
  averageHoldMinutes: number | null;
  best: { underlyingSymbol: string; strategy: string; netPnl: number } | null;
  worst: { underlyingSymbol: string; strategy: string; netPnl: number } | null;
  byStrategy: EodBreakdownRow[];
  bySymbol: EodBreakdownRow[];
}

export interface EodAccount {
  userId: string;
  traderType: string | null;
  riskLevel: string | null;
  name?: string | null;
  email?: string | null;
  accountCapital?: number | null;
  autoPilot?: boolean;
}

export interface EodInput {
  date: string; // IST yyyy-mm-dd
  account: EodAccount;
  executionMode: ExecutionMode;
  /** True only once broker-confirmed orders/positions back the numbers. Always false while the app is paper/tracking. */
  brokerReconciled: boolean;
  realized: { netPnl: number; closedCount: number; wins: number; losses: number };
  open: { count: number; unrealizedPnl: number | null; unavailable: number };
  simulatedIdeas: { count: number };
  recommendations: { total: number; actionable: number; actedUpon: number; rejectionsTracked: boolean };
  risk: { dailyLossLimit: number | null; dayNet: number | null; maxPositions: number | null; openPositions: number };
  ledger: EodTradeRow[];
  missedCount: number;
  feedIssues: string[];
  /** A multi-day report's first and last IST day (inclusive); absent = the single day `date`. */
  period?: { from: string; to: string };
  /** Realized results per IST day of the period. */
  daily?: EodDay[];
}

/** One IST day's realized results - the calendar cell and the period report's day-by-day line. */
export interface EodDay {
  date: string;
  netPnl: number;
  grossPnl: number;
  charges: number;
  /** Trades with an exit that day. */
  closedTrades: number;
  wins: number;
  losses: number;
  /** Trades bought that day. */
  entries: number;
}

export interface EndOfDayReport {
  /** The report's day - for a period report, its last day. */
  date: string;
  /** The days covered (inclusive, IST); from = to for a single day. */
  period: { from: string; to: string; days: number };
  /** Realized results per day of the period (days with activity). */
  daily: EodDay[];
  /** When the report was built (ISO). */
  generatedAt: string;
  account: EodInput["account"];
  executionMode: ExecutionMode;
  provisional: boolean;
  executiveSummary: {
    realizedNetPnl: number;
    closedTrades: number;
    wins: number;
    losses: number;
    /** Separate from realized, by design - never added into it. */
    unrealizedPnl: number | null;
    openPositions: number;
    recommendations: number;
    actionable: number;
    actedUpon: number;
    riskUtilizationPercent: number | null;
    remainingLossAllowance: number | null;
  };
  ledger: EodTradeRow[];
  openPositions: EodTradeRow[];
  performance: EodPerformance;
  missedOpportunities: number;
  health: { brokerReconciled: boolean; feedIssues: string[]; openUnavailable: number };
  caveats: string[];
}

const round = (x: number) => Math.round(x * 100) / 100;

function breakdown(rows: EodTradeRow[], keyOf: (row: EodTradeRow) => string): EodBreakdownRow[] {
  const map = new Map<string, EodBreakdownRow>();
  for (const row of rows) {
    const key = keyOf(row);
    const entry = map.get(key) ?? { key, trades: 0, wins: 0, netPnl: 0 };
    entry.trades += 1;
    if ((row.realizedNet ?? 0) > 0) entry.wins += 1;
    entry.netPnl = round(entry.netPnl + (row.realizedNet ?? 0));
    map.set(key, entry);
  }
  return [...map.values()].sort((a, b) => b.netPnl - a.netPnl);
}

/** Pure: the day's performance figures from the closed (ledger) and open rows. */
export function dayPerformance(closed: EodTradeRow[], open: EodTradeRow[], from: string, to = from): EodPerformance {
  const nets = closed.map((row) => row.realizedNet ?? 0);
  const wins = nets.filter((x) => x > 0);
  const losses = nets.filter((x) => x <= 0);
  const sum = (xs: number[]) => round(xs.reduce((a, b) => a + b, 0));
  const capitalClosed = sum(closed.map((row) => row.capitalUsed ?? 0));
  const seen = new Set<string>();
  const enteredToday = [...closed, ...open].filter((row) => {
    if (!row.enteredAt || seen.has(row.tradeId)) return false;
    seen.add(row.tradeId);
    const day = toIstDay(row.enteredAt);
    return day >= from && day <= to;
  });
  const holds = closed.map((row) => row.holdMinutes).filter((x): x is number => typeof x === "number");
  const sorted = [...closed].sort((a, b) => (b.realizedNet ?? 0) - (a.realizedNet ?? 0));
  const pick = (row: EodTradeRow | undefined) => (row ? { underlyingSymbol: row.underlyingSymbol, strategy: row.strategy, netPnl: round(row.realizedNet ?? 0) } : null);
  return {
    entries: enteredToday.length,
    capitalUsed: sum(enteredToday.map((row) => row.capitalUsed ?? 0)),
    grossPnl: sum(closed.map((row) => row.grossPnl ?? row.realizedNet ?? 0)),
    charges: sum(closed.map((row) => row.charges ?? 0)),
    netPnl: sum(nets),
    returnOnCapitalPercent: capitalClosed > 0 ? round((sum(nets) / capitalClosed) * 100) : null,
    winRatePercent: closed.length ? round((wins.length / closed.length) * 100) : null,
    averageWin: wins.length ? round(sum(wins) / wins.length) : null,
    averageLoss: losses.length ? round(sum(losses) / losses.length) : null,
    profitFactor: wins.length && losses.length && sum(losses) !== 0 ? round(sum(wins) / Math.abs(sum(losses))) : null,
    averageHoldMinutes: holds.length ? Math.round(holds.reduce((a, b) => a + b, 0) / holds.length) : null,
    best: pick(sorted[0]),
    worst: pick(sorted.length > 1 ? sorted[sorted.length - 1] : undefined),
    byStrategy: breakdown(closed, (row) => row.strategy),
    bySymbol: breakdown(closed, (row) => row.underlyingSymbol),
  };
}

/** IST yyyy-mm-dd of an ISO timestamp. */
const toIstDay = (iso: string) => new Date(new Date(iso).getTime() + 330 * 60_000).toISOString().slice(0, 10);

/** Pure: assemble the structured report and its honesty caveats from already-gathered numbers. */
export function assembleEndOfDayReport(input: EodInput, generatedAt = new Date().toISOString()): EndOfDayReport {
  const closed = input.ledger.filter((row) => row.state === "CLOSED");
  const open = input.ledger.filter((row) => row.state === "OPEN");

  // Risk utilisation is measured on the day's net, against the configured daily loss limit.
  const limit = input.risk.dailyLossLimit;
  const dayNet = input.risk.dayNet;
  const riskUtilizationPercent =
    limit && limit > 0 && dayNet !== null && dayNet < 0 ? round((Math.abs(dayNet) / limit) * 100) : limit && limit > 0 ? 0 : null;
  const remainingLossAllowance = limit && limit > 0 && dayNet !== null ? round(Math.max(0, limit - Math.max(0, -dayNet))) : null;

  const period = input.period ?? { from: input.date, to: input.date };
  const days = Math.round((Date.parse(`${period.to}T00:00:00Z`) - Date.parse(`${period.from}T00:00:00Z`)) / 86_400_000) + 1;
  const provisional = input.executionMode !== "LIVE" || !input.brokerReconciled;
  const caveats: string[] = [];
  if (input.executionMode !== "LIVE") caveats.push(`${input.executionMode} mode - no real broker orders were placed; figures are tracked/simulated, not broker-confirmed.`);
  if (!input.brokerReconciled) caveats.push("Not broker-reconciled - P&L and positions are from internal records only; treat as provisional.");
  if (input.open.unavailable > 0) caveats.push(`${input.open.unavailable} open position(s) had no live price, so their unrealized P&L is unavailable and excluded from the unrealized total.`);
  if (!input.recommendations.rejectionsTracked) caveats.push("Rejected recommendations are not persisted, so the recommendation count covers published (actionable/watch) setups only.");
  caveats.push("Unrealized P&L on open positions is not realized profit and is reported separately.");
  if (days > 1) caveats.push("Period report: open positions are as of now; the daily loss limit applies per day - see the day-by-day table.");

  return {
    date: input.date,
    period: { ...period, days },
    daily: input.daily ?? [],
    generatedAt,
    account: input.account,
    executionMode: input.executionMode,
    provisional,
    executiveSummary: {
      realizedNetPnl: round(input.realized.netPnl),
      closedTrades: input.realized.closedCount,
      wins: input.realized.wins,
      losses: input.realized.losses,
      unrealizedPnl: input.open.unrealizedPnl === null ? null : round(input.open.unrealizedPnl),
      openPositions: input.open.count,
      recommendations: input.recommendations.total,
      actionable: input.recommendations.actionable,
      actedUpon: input.recommendations.actedUpon,
      riskUtilizationPercent,
      remainingLossAllowance,
    },
    ledger: closed,
    openPositions: open,
    performance: dayPerformance(closed, open, period.from, period.to),
    missedOpportunities: input.missedCount,
    health: { brokerReconciled: input.brokerReconciled, feedIssues: input.feedIssues, openUnavailable: input.open.unavailable },
    caveats,
  };
}

const inr = (x: number | null) => (x === null ? "—" : `${x < 0 ? "-" : ""}₹${Math.round(Math.abs(x)).toLocaleString("en-IN")}`);

const signed = (x: number | null | undefined) => (x === null || x === undefined ? "—" : `${x > 0 ? "+" : ""}${inr(x)}`);
const time = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Kolkata" }) : "—");
const holdText = (minutes: number | null | undefined) => (minutes === null || minutes === undefined ? "—" : minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`);
const legText = (leg: EodLegRow) => `${leg.action} ${leg.optionType === "EQ" ? "shares" : `${leg.strike ?? ""} ${leg.optionType}`} @ ${leg.entryPrice ?? "—"}${leg.exitPrice !== null ? ` → ${leg.exitPrice}` : ""}`;

/** Renders the report as Markdown for persistence / delivery (§12). */
export function renderEndOfDayMarkdown(report: EndOfDayReport): string {
  const s = report.executiveSummary;
  const p = report.performance;
  const lines: string[] = [];
  const multi = report.period && report.period.from !== report.period.to;
  lines.push(`# ${multi ? `Trading report — ${report.period.from} to ${report.period.to}` : `End-of-day report — ${report.date}`}${report.provisional ? " (provisional)" : ""}`);
  lines.push(`${report.account.name ?? report.account.email ?? "Account"} · ${report.account.traderType ?? "unset"} · risk ${report.account.riskLevel ?? "unset"} · mode ${report.executionMode}${report.account.accountCapital ? ` · capital ${inr(report.account.accountCapital)}` : ""}`);
  lines.push("");
  lines.push("## Executive summary");
  lines.push(`- Realized net P&L: **${signed(s.realizedNetPnl)}** (${s.closedTrades} closed · ${s.wins}W/${s.losses}L)`);
  lines.push(`- Gross ${signed(p.grossPnl)} · charges ${inr(p.charges)} · return on capital ${p.returnOnCapitalPercent === null ? "—" : `${p.returnOnCapitalPercent}%`}`);
  lines.push(`- Bought today: ${p.entries} trade(s), ${inr(p.capitalUsed)} capital used`);
  lines.push(`- Win rate ${p.winRatePercent === null ? "—" : `${p.winRatePercent}%`} · avg win ${signed(p.averageWin)} · avg loss ${signed(p.averageLoss)} · profit factor ${p.profitFactor ?? "—"} · avg hold ${holdText(p.averageHoldMinutes)}`);
  if (p.best) lines.push(`- Best: ${p.best.underlyingSymbol} ${p.best.strategy} ${signed(p.best.netPnl)}${p.worst ? ` · worst: ${p.worst.underlyingSymbol} ${p.worst.strategy} ${signed(p.worst.netPnl)}` : ""}`);
  lines.push(`- Unrealized (open, not realized): ${signed(s.unrealizedPnl)} across ${s.openPositions} open`);
  lines.push(`- Recommendations: ${s.recommendations} (${s.actionable} actionable · ${s.actedUpon} acted on)`);
  lines.push(`- Risk used: ${s.riskUtilizationPercent === null ? "—" : `${s.riskUtilizationPercent}%`} · remaining loss allowance ${inr(s.remainingLossAllowance)}`);
  lines.push("");
  lines.push("## Closed trades");
  if (report.ledger.length === 0) lines.push("_None closed today._");
  else {
    lines.push("| Trade | In | Out | Held | Qty | Capital | Gross | Charges | Net | Return | Exit reason |");
    lines.push("|---|---|---|---|---|---|---|---|---|---|---|");
    for (const row of report.ledger) {
      lines.push(`| ${row.underlyingSymbol} ${row.strategy} | ${time(row.enteredAt)} | ${time(row.exitedAt)} | ${holdText(row.holdMinutes)} | ${row.quantity ?? "—"} | ${inr(row.capitalUsed ?? null)} | ${signed(row.grossPnl)} | ${inr(row.charges ?? null)} | **${signed(row.realizedNet)}** | ${row.returnPercent === null || row.returnPercent === undefined ? "—" : `${row.returnPercent}%`} | ${row.exitReason ?? "—"} |`);
    }
    for (const row of report.ledger) if (row.legs?.length) lines.push(`- ${row.underlyingSymbol} ${row.strategy}: ${row.legs.map(legText).join("; ")}`);
  }
  lines.push("");
  lines.push("## Open positions (unrealized)");
  if (report.openPositions.length === 0) lines.push("_None open._");
  for (const row of report.openPositions) lines.push(`- ${row.underlyingSymbol} ${row.strategy}: ${signed(row.unrealizedPnl)} unrealized · in ${time(row.enteredAt)} · capital ${inr(row.capitalUsed ?? null)}${row.legs?.length ? ` · ${row.legs.map(legText).join("; ")}` : ""}`);
  if (multi && report.daily.length) {
    lines.push("");
    lines.push("## Day by day");
    lines.push("| Day | Closed | Won | Lost | Bought | Gross | Charges | Net |");
    lines.push("|---|---|---|---|---|---|---|---|");
    for (const d of report.daily) lines.push(`| ${d.date} | ${d.closedTrades} | ${d.wins} | ${d.losses} | ${d.entries} | ${signed(d.grossPnl)} | ${inr(d.charges)} | **${signed(d.netPnl)}** |`);
  }
  if (p.byStrategy.length) {
    lines.push("");
    lines.push("## By strategy");
    for (const b of p.byStrategy) lines.push(`- ${b.key}: ${b.trades} trade(s), ${b.wins} won, ${signed(b.netPnl)}`);
  }
  lines.push("");
  lines.push("## Caveats");
  for (const c of report.caveats) lines.push(`- ${c}`);
  return lines.join("\n");
}

type LegJson = { action?: string; optionType?: string; strike?: number; expiry?: string; entryPrice?: number; ltp?: number };
type FillJson = { index: number; price: number };
type ExitJson = { at: string; lots: number; fills?: FillJson[]; gross: number; charges: number; net: number; reason: string | null };
type SnapshotJson = { spot?: number | null; capitalPerLot?: number | null; entryTrigger?: string | null; score?: number; confidenceLevel?: string | null; prediction?: { summary?: string } | null; entry?: { kind?: "DEBIT" | "CREDIT" | null } };

const minutesBetween = (from: Date | null, to: Date | null) => (from && to ? Math.max(0, Math.round((to.getTime() - from.getTime()) / 60_000)) : null);

/**
 * Pure: the report rows for one IST day from the trade records. Closed = trades with an exit that day (realized = those
 * exits only, so a partial exit yesterday is not counted again); open = positions still held that were bought by the
 * end of the day, with `openPnl` (unrealized, after spread) by trade id.
 */
export function tradeRowsForDay(trades: TrackedTrade[], date: string, openPnl: Map<string, number | null>): { closed: EodTradeRow[]; open: EodTradeRow[] } {
  return tradeRowsForRange(trades, date, date, openPnl);
}

/** Start of an IST day (ms) and the start of the day after `to`. */
const istRange = (from: string, to: string) => ({ start: new Date(`${from}T00:00:00+05:30`).getTime(), end: new Date(`${to}T00:00:00+05:30`).getTime() + 86_400_000 });

/** Pure: like tradeRowsForDay for the IST days from..to (inclusive) - one row per trade, its exits in the period summed. */
export function tradeRowsForRange(trades: TrackedTrade[], from: string, to: string, openPnl: Map<string, number | null>): { closed: EodTradeRow[]; open: EodTradeRow[] } {
  const { start: dayStart, end: dayEnd } = istRange(from, to);
  const closed: EodTradeRow[] = [];
  const open: EodTradeRow[] = [];
  for (const trade of trades) {
    if (trade.tradeState !== "ENTERED" && trade.tradeState !== "EXITED") continue; // ideas are not trades
    const entered = trade.enteredAt ?? trade.openedAt;
    const exits = ((trade.exits as unknown as ExitJson[] | null) ?? []).filter((exit) => {
      const at = new Date(exit.at).getTime();
      return at >= dayStart && at < dayEnd;
    });
    const legsJson = (trade.legs as unknown as LegJson[] | null) ?? [];
    const fills = new Map(((trade.entryFills as unknown as FillJson[] | null) ?? []).map((fill) => [fill.index, fill.price]));
    const lastExit = exits.length ? exits[exits.length - 1] : null;
    const exitFills = new Map((lastExit?.fills ?? []).map((fill) => [fill.index, fill.price]));
    const snapshot = (trade.snapshot as unknown as SnapshotJson | null) ?? null;
    const quantity = trade.lots * trade.lotSize;
    const entryType = trade.entryNetPerUnit > 0 ? "CREDIT" : trade.entryNetPerUnit < 0 ? "DEBIT" : (snapshot?.entry?.kind ?? null);
    const premium = round(Math.abs(trade.entryNetPerUnit) * quantity);
    const capitalUsed =
      snapshot?.capitalPerLot && snapshot.capitalPerLot > 0
        ? round(snapshot.capitalPerLot * trade.lots)
        : entryType === "DEBIT"
          ? premium
          : trade.maxLoss
            ? round(Math.abs(trade.maxLoss) * trade.lots)
            : premium || null;
    const legs: EodLegRow[] = legsJson.map((leg, index) => ({
      action: leg.action ?? "",
      optionType: leg.optionType ?? "",
      strike: leg.optionType === "EQ" ? null : (leg.strike ?? null),
      expiry: leg.expiry ? leg.expiry.slice(0, 10) : null,
      entryPrice: fills.get(index) ?? leg.entryPrice ?? leg.ltp ?? null,
      exitPrice: lastExit ? (exitFills.get(index) ?? null) : null,
    }));
    const entryReason = trade.sourceStrategy && trade.lockKind === "LEG" ? `${trade.sourceStrategy}${snapshot?.entryTrigger ? ` - ${snapshot.entryTrigger}` : ""}` : (snapshot?.entryTrigger ?? snapshot?.prediction?.summary ?? null);
    const common = {
      tradeId: trade.id,
      underlyingSymbol: trade.underlyingSymbol,
      strategy: trade.strategy,
      lockKind: trade.lockKind,
      source: trade.sourceStrategy,
      expiry: trade.expiry,
      enteredAt: entered.toISOString(),
      lots: trade.lots,
      lotSize: trade.lotSize,
      quantity,
      entryType,
      premium,
      capitalUsed,
      maxLoss: trade.maxLoss === null ? null : round(Math.abs(trade.maxLoss) * trade.lots),
      maxProfit: trade.maxProfit === null ? null : round(trade.maxProfit * trade.lots),
      peakPnl: trade.peakPnl,
      troughPnl: trade.troughPnl,
      spotAtEntry: snapshot?.spot ?? null,
      entryReason,
      score: snapshot?.score ?? null,
      confidence: snapshot?.confidenceLevel ?? null,
      legs,
    };
    if (exits.length) {
      const net = round(exits.reduce((sum, exit) => sum + exit.net, 0));
      const exitedAt = new Date(lastExit!.at);
      closed.push({
        ...common,
        state: "CLOSED",
        realizedNet: net,
        unrealizedPnl: null,
        exitReason: lastExit!.reason ?? trade.closeReason ?? null,
        exitedAt: exitedAt.toISOString(),
        holdMinutes: minutesBetween(entered, exitedAt),
        grossPnl: round(exits.reduce((sum, exit) => sum + exit.gross, 0)),
        charges: round(exits.reduce((sum, exit) => sum + exit.charges, 0)),
        returnPercent: capitalUsed ? round((net / capitalUsed) * 100) : null,
      });
    }
    if (trade.tradeState === "ENTERED" && trade.exitedLots < trade.lots && entered.getTime() < dayEnd) {
      const pnl = openPnl.get(trade.id) ?? null;
      open.push({ ...common, state: "OPEN", realizedNet: null, unrealizedPnl: pnl, exitReason: null, exitedAt: null, holdMinutes: minutesBetween(entered, new Date(Math.min(Date.now(), dayEnd))), grossPnl: null, charges: null, returnPercent: pnl !== null && capitalUsed ? round((pnl / capitalUsed) * 100) : null });
    }
  }
  const byTime = (a: EodTradeRow, b: EodTradeRow) => (a.enteredAt ?? "").localeCompare(b.enteredAt ?? "");
  return { closed: closed.sort((a, b) => (a.exitedAt ?? "").localeCompare(b.exitedAt ?? "")), open: open.sort(byTime) };
}

/**
 * Pure: realized results per IST day from..to (inclusive), from every exit and entry recorded - only days with activity.
 * A trade exited in parts on one day counts once that day.
 */
export function dailySummary(trades: TrackedTrade[], from: string, to: string): EodDay[] {
  const days = new Map<string, EodDay & { tradeNets: Map<string, number> }>();
  const dayOf = (date: string) => {
    let entry = days.get(date);
    if (!entry) {
      entry = { date, netPnl: 0, grossPnl: 0, charges: 0, closedTrades: 0, wins: 0, losses: 0, entries: 0, tradeNets: new Map() };
      days.set(date, entry);
    }
    return entry;
  };
  for (const trade of trades) {
    if (trade.tradeState !== "ENTERED" && trade.tradeState !== "EXITED") continue;
    const entered = toIstDay((trade.enteredAt ?? trade.openedAt).toISOString());
    if (entered >= from && entered <= to) dayOf(entered).entries += 1;
    for (const exit of (trade.exits as unknown as ExitJson[] | null) ?? []) {
      const day = toIstDay(exit.at);
      if (day < from || day > to) continue;
      const entry = dayOf(day);
      entry.netPnl += exit.net;
      entry.grossPnl += exit.gross;
      entry.charges += exit.charges;
      entry.tradeNets.set(trade.id, (entry.tradeNets.get(trade.id) ?? 0) + exit.net);
    }
  }
  return [...days.values()]
    .map(({ tradeNets, ...day }) => {
      const nets = [...tradeNets.values()];
      return { ...day, netPnl: round(day.netPnl), grossPnl: round(day.grossPnl), charges: round(day.charges), closedTrades: nets.length, wins: nets.filter((x) => x > 0).length, losses: nets.filter((x) => x <= 0).length };
    })
    .sort((a, b) => a.date.localeCompare(b.date));
}

const istToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

/** Gathers the day's recorded activity for a user and assembles the report (PAPER - no broker layer yet). */
export async function buildEndOfDayReport(userId: string, date = istToday()): Promise<EndOfDayReport> {
  return buildTradingReport(userId, { from: date, to: date });
}

/**
 * The report for IST days from..to (inclusive) - one day, a week, a month - or "ALL" (from the first trade to today).
 * Realized = exits inside the period; open positions are as of now.
 */
export async function buildTradingReport(userId: string, range: { from: string; to: string } | "ALL"): Promise<EndOfDayReport> {
  const [user, pnl, trades] = await Promise.all([userRepository.findById(userId), getPnlDashboard(userId), trackedTradeRepository.findTradesForReport(userId)]);
  const today = istToday();
  const first = trades.reduce<string | null>((min, trade) => {
    if (trade.tradeState !== "ENTERED" && trade.tradeState !== "EXITED") return min;
    const day = toIstDay((trade.enteredAt ?? trade.openedAt).toISOString());
    return min === null || day < min ? day : min;
  }, null);
  const { from, to } = range === "ALL" ? { from: first ?? today, to: today } : range;
  const single = from === to;

  // Effective risk limits: the user's own daily loss limit, else the platform default;
  // the position cap the auto-pilot uses, else its default.
  const prefs: AlertPrefs = alertPrefsFor(user?.riskLevel ?? null, (user?.tradeAlertPrefs as Partial<AlertPrefs> | null) ?? null);
  const storedPrefs = (user?.tradeAlertPrefs ?? {}) as Record<string, unknown>;
  const dailyLossLimit = prefs.dailyLossLimit ?? env.risk.dailyMaxLoss;
  const maxPositions =
    typeof storedPrefs.autoPilotMaxPositions === "number" ? storedPrefs.autoPilotMaxPositions : env.autoPilot.maxPositionsPerUser > 0 ? env.autoPilot.maxPositionsPerUser : null;

  // Recommendations the radar generated in the period. The radar is global
  // (not per-user), so this reflects what was surfaced across the platform.
  const { start, end } = istRange(from, to);
  const tally = await snapshotRepository
    .tallyGeneratedBetween(new Date(start), new Date(end))
    .catch((err) => {
      logger.warn({ err, userId, from, to }, "EOD: recommendation tally unavailable, reporting 0");
      return { total: 0, actionable: 0 };
    });

  // Only this period's exits count as its realized P&L (the P&L dashboard's realized total is all-time).
  const openPnl = new Map(pnl.openEstimated.items.map((item) => [item.id, item.pnl ?? null]));
  const { closed, open } = tradeRowsForRange(trades, from, to, openPnl);
  const realizedNet = round(closed.reduce((sum, row) => sum + (row.realizedNet ?? 0), 0));
  const fullyClosed = closed.filter((row) => !open.some((o) => o.tradeId === row.tradeId));
  const unrealizedKnown = open.filter((row) => row.unrealizedPnl !== null);
  const entries = [...closed, ...open].filter((row, i, all) => all.findIndex((r) => r.tradeId === row.tradeId) === i && row.enteredAt && Date.parse(row.enteredAt) >= start && Date.parse(row.enteredAt) < end);

  return assembleEndOfDayReport({
    date: to,
    period: { from, to },
    daily: dailySummary(trades, from, to),
    account: { userId, traderType: user?.traderType ?? null, riskLevel: user?.riskLevel ?? null, name: user?.name ?? null, email: user?.email ?? null, accountCapital: user?.accountCapital ?? null, autoPilot: storedPrefs.autoPilotEnabled === true },
    executionMode: "PAPER",
    brokerReconciled: false,
    realized: { netPnl: realizedNet, closedCount: fullyClosed.length, wins: fullyClosed.filter((row) => (row.realizedNet ?? 0) > 0).length, losses: fullyClosed.filter((row) => (row.realizedNet ?? 0) <= 0).length },
    open: { count: open.length, unrealizedPnl: unrealizedKnown.length ? round(unrealizedKnown.reduce((sum, row) => sum + (row.unrealizedPnl ?? 0), 0)) : null, unavailable: open.length - unrealizedKnown.length },
    simulatedIdeas: { count: pnl.ideasSimulated.items.length },
    recommendations: { total: tally.total, actionable: tally.actionable, actedUpon: entries.length, rejectionsTracked: false },
    // The daily loss limit is per day - a period report has no single day to measure it on.
    risk: { dailyLossLimit: single ? dailyLossLimit : null, dayNet: realizedNet, maxPositions, openPositions: open.length },
    ledger: [...closed, ...open],
    missedCount: pnl.missedProfit?.items?.length ?? 0,
    feedIssues: [],
  });
}

export interface ReportCalendar {
  /** yyyy-mm (IST). */
  month: string;
  days: EodDay[];
  totals: { netPnl: number; grossPnl: number; charges: number; closedTrades: number; wins: number; losses: number; entries: number; tradingDays: number; greenDays: number; redDays: number };
}

/** Pure: a month's calendar - per-day results and the month's totals. */
export function calendarFor(trades: TrackedTrade[], month: string): ReportCalendar {
  const [year, mon] = month.split("-").map(Number);
  const last = new Date(Date.UTC(year!, mon!, 0)).getUTCDate();
  const days = dailySummary(trades, `${month}-01`, `${month}-${String(last).padStart(2, "0")}`);
  const sum = (pick: (d: EodDay) => number) => round(days.reduce((total, d) => total + pick(d), 0));
  const traded = days.filter((d) => d.closedTrades > 0);
  return {
    month,
    days,
    totals: {
      netPnl: sum((d) => d.netPnl),
      grossPnl: sum((d) => d.grossPnl),
      charges: sum((d) => d.charges),
      closedTrades: sum((d) => d.closedTrades),
      wins: sum((d) => d.wins),
      losses: sum((d) => d.losses),
      entries: sum((d) => d.entries),
      tradingDays: traded.length,
      greenDays: traded.filter((d) => d.netPnl > 0).length,
      redDays: traded.filter((d) => d.netPnl <= 0).length,
    },
  };
}

/** The month calendar for one user. */
export async function buildReportCalendar(userId: string, month: string): Promise<ReportCalendar> {
  return calendarFor(await trackedTradeRepository.findTradesForReport(userId), month);
}

// ---------------------------------------------------------------------------
// Autonomous scheduled delivery (§12) - runs server-side, no user action.
// ---------------------------------------------------------------------------

/** IST calendar parts for a timestamp, without pulling in a date library. */
function istParts(now: number): { day: string; minutes: number; weekday: number } {
  const ist = new Date(now + 5.5 * 60 * 60 * 1000);
  const day = ist.toISOString().slice(0, 10);
  return { day, minutes: ist.getUTCHours() * 60 + ist.getUTCMinutes(), weekday: ist.getUTCDay() };
}

/**
 * Pure timing gate: should the end-of-day run fire now? True only when enabled,
 * on a weekday, at/after the configured IST time, and not already run today.
 */
export function shouldRunEod(
  now: number,
  lastRunDay: string | null,
  cfg: { enabled: boolean; istHour: number; istMinute: number } = env.eodReport
): boolean {
  if (!cfg.enabled) return false;
  const { day, minutes, weekday } = istParts(now);
  if (weekday === 0 || weekday === 6) return false; // weekend - exchange shut
  if (minutes < cfg.istHour * 60 + cfg.istMinute) return false;
  return lastRunDay !== day;
}

/** Best-effort Telegram delivery of a report; never throws. Returns whether it was sent. */
async function deliverReport(user: { tradeAlertPrefs: unknown }, markdown: string): Promise<boolean> {
  const token = env.notifications.telegramBotToken;
  const prefs = (user.tradeAlertPrefs ?? {}) as Record<string, unknown>;
  const channels = (prefs.channels ?? {}) as Record<string, unknown>;
  const chatId = typeof channels.telegramChatId === "string" ? channels.telegramChatId : null;
  if (!token || !chatId) return false;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // Telegram caps a message at 4096 chars; the report is short, but trim defensively.
      body: JSON.stringify({ chat_id: chatId, text: markdown.slice(0, 4000), disable_web_page_preview: true }),
    });
    return true;
  } catch (err) {
    logger.warn({ err }, "EOD report Telegram delivery failed");
    return false;
  }
}

let lastEodRunDay: string | null = null;

/** Idempotent: generates, persists and delivers the day's report for each opted-in user. Safe to call every minute. */
export async function runScheduledEndOfDayReports(now = Date.now()): Promise<{ generated: number; delivered: number }> {
  if (!shouldRunEod(now, lastEodRunDay)) return { generated: 0, delivered: 0 };
  const { day } = istParts(now);
  lastEodRunDay = day; // claim the slot before the work, so a slow run never double-fires

  const users = await userRepository.findAutoPilotUsers().catch((err) => {
    logger.warn({ err }, "EOD scheduler: failed to load users");
    return [];
  });
  let generated = 0;
  let delivered = 0;
  for (const user of users) {
    try {
      const report = await buildEndOfDayReport(user.id, day);
      const markdown = renderEndOfDayMarkdown(report);
      mkdirSync(env.eodReport.dir, { recursive: true });
      writeFileSync(path.join(env.eodReport.dir, `eod-${user.id}-${day}.md`), markdown);
      generated += 1;
      if (await deliverReport(user, markdown)) delivered += 1;
    } catch (err) {
      logger.warn({ err, userId: user.id }, "EOD report generation failed for user");
    }
  }
  logger.info({ day, users: users.length, generated, delivered }, "Autonomous end-of-day reports complete");
  return { generated, delivered };
}

let eodTimer: ReturnType<typeof setInterval> | null = null;

/** Starts the once-a-minute tick that fires the report at the configured IST time. No-op unless enabled. */
export function startEndOfDayReportScheduler(intervalMs = 60_000): void {
  if (!env.eodReport.enabled || eodTimer) return;
  logger.info({ istHour: env.eodReport.istHour, istMinute: env.eodReport.istMinute }, "Starting autonomous end-of-day report scheduler");
  eodTimer = setInterval(() => void runScheduledEndOfDayReports().catch((err) => logger.warn({ err }, "EOD scheduler tick error")), intervalMs);
}

export function stopEndOfDayReportScheduler(): void {
  if (eodTimer) {
    clearInterval(eodTimer);
    eodTimer = null;
  }
}
