import type { TrackedTrade, User } from "@prisma/client";
import * as userRepository from "../repositories/user.repository.js";
import * as trackedTradeRepository from "../repositories/trackedTrade.repository.js";
import * as watchlistRepository from "../repositories/watchlist.repository.js";
import { getPnlDashboard, listLockedTrades } from "./trackedTrade.service.js";
import { dailyLossLimit, mayCloseOwnTrade, readConfig, withAutoPilotLevels } from "./autoPilot.service.js";
import * as watchlistService from "./watchlist.service.js";
import { getProvenStrategies, horizonForTraderType } from "./strategyEvidence.service.js";
import * as activity from "./activity.service.js";
import { validationGateMode } from "./validationGate.js";
import type { ListTradesQuery } from "../models/trackedTrade.model.js";

/**
 * Admin user-management panel (live "CCTV"): one aggregated card per user for the grid,
 * and a full per-user detail. Everything is read-only - the admin watches, it never trades.
 * Each per-user lookup is wrapped so one user's failure (e.g. schema-paused P&L) never
 * blanks the whole board.
 */

const round = (x: number) => Math.round(x * 100) / 100;
const num = (x: unknown): number => {
  const n = Number(x);
  return Number.isFinite(n) ? n : 0;
};

export interface AdminPositionLite {
  symbol: string;
  strategy: string;
  tradeState: string;
  monitorStatus: string;
  atRisk: number;
}

export interface AdminUserCard {
  id: string;
  name: string | null;
  email: string;
  role: string;
  traderType: string | null;
  riskLevel: string;
  createdAt: string;
  active: boolean;
  lastSeenAt: string | null;
  /** maxPositions null = unlimited. */
  autoPilot: { enabled: boolean; maxPositions: number | null; managed: number };
  realizedPnl: number;
  unrealizedPnl: number | null;
  wins: number;
  losses: number;
  openPositions: number;
  invested: number;
  watchlistCount: number;
  topPositions: AdminPositionLite[];
  /** Sum of every trade in profit (realized + open, after charges) - shown beside the net so winners aren't buried by it. */
  grossProfit: number;
  /** Sum of every trade in loss (negative). grossProfit + grossLoss = realized + unrealized. */
  grossLoss: number;
  winningTrades: number;
  losingTrades: number;
  /** This user's best trades in profit, best first (up to TOP_WINNERS_PER_USER). */
  topWinners: TradeResult[];
}

export interface TradeResult {
  symbol: string;
  strategy: string;
  /** Realized + open P&L of the trade, after charges. */
  pnl: number;
  /** Still (partly) open - part of the P&L is not booked yet. */
  open: boolean;
}

const TOP_WINNERS_PER_USER = 3;
const TOP_WINNERS_BOARD = 8;

type PnlDashboard = Awaited<ReturnType<typeof getPnlDashboard>>;

/**
 * One P&L per trade: a partly closed trade appears in both the realized and the open lists, so the two are added up by
 * id before a trade is counted as a winner or a loser. A trade with no price at all is left out. Pure.
 */
export function tradeResults(pnl: PnlDashboard | null): TradeResult[] {
  if (!pnl) return [];
  const byId = new Map<string, TradeResult & { priced: boolean }>();
  const entry = (it: { id: string; underlyingSymbol: string; strategy: unknown }) => {
    let row = byId.get(it.id);
    if (!row) {
      row = { symbol: it.underlyingSymbol, strategy: String(it.strategy), pnl: 0, open: false, priced: false };
      byId.set(it.id, row);
    }
    return row;
  };
  for (const it of pnl.realized.items) {
    const row = entry(it);
    row.pnl += it.realized;
    row.priced = true;
    if (!it.closed) row.open = true;
  }
  for (const it of pnl.openEstimated.items) {
    const row = entry(it);
    row.open = true;
    if (it.pnl !== null) {
      row.pnl += it.pnl;
      row.priced = true;
    }
  }
  return [...byId.values()].filter((r) => r.priced).map(({ priced: _priced, ...r }) => ({ ...r, pnl: round(r.pnl) }));
}

/** Profit / loss split of a set of trade results. Pure. */
export function splitResults(results: TradeResult[]) {
  const winners = results.filter((r) => r.pnl > 0).sort((a, b) => b.pnl - a.pnl);
  const losers = results.filter((r) => r.pnl < 0);
  return {
    grossProfit: round(winners.reduce((s, r) => s + r.pnl, 0)),
    grossLoss: round(losers.reduce((s, r) => s + r.pnl, 0)),
    winningTrades: winners.length,
    losingTrades: losers.length,
    winners,
  };
}

function autoPilotOf(user: Pick<User, "tradeAlertPrefs">, open: TrackedTrade[]) {
  const cfg = readConfig(user);
  // Its own trades plus the user's own ones it will close when their plan says exit.
  const ids = new Set(cfg.managedIds);
  const managed = cfg.enabled ? open.filter((trade) => ids.has(trade.id) || mayCloseOwnTrade(trade)).length : 0;
  return { enabled: cfg.enabled, maxPositions: Number.isFinite(cfg.maxPositions) ? cfg.maxPositions : null, managed };
}

/** Trades entered before `since` - left out of a period view, but always counted and reported, never dropped silently. */
export interface ExcludedTotals {
  trades: number;
  realizedPnl: number;
  unrealizedPnl: number;
}

/** A trade belongs to the period when it was entered at or after `since` (no `since` = all time). */
const inPeriod = (enteredAt: string | Date | null | undefined, since: Date | null): boolean => {
  if (!since) return true;
  const ms = enteredAt instanceof Date ? enteredAt.getTime() : enteredAt ? Date.parse(enteredAt) : NaN;
  return Number.isFinite(ms) && ms >= since.getTime();
};

async function cardFor(user: User, now: number, since: Date | null = null, excluded?: ExcludedTotals): Promise<AdminUserCard> {
  const [fullPnl, allOpen, watchlist] = await Promise.all([
    getPnlDashboard(user.id).catch(() => null),
    trackedTradeRepository.findOpenByUser(user.id).catch(() => []),
    watchlistRepository.listForUser(user.id).catch(() => []),
  ]);
  const pnl = fullPnl && since ? periodPnl(fullPnl, since, excluded) : fullPnl;
  const open = allOpen.filter((t) => inPeriod(t.enteredAt ?? t.openedAt, since));
  const invested = round(open.reduce((sum, t) => sum + num(t.maxLoss), 0));

  // "Last seen" is the most recent of: live presence (an authed request since the server started)
  // and durable trade activity (a position opened or closed). So it stays meaningful across restarts
  // instead of resetting everyone to "never" - a user who has ever traded always has a real timestamp.
  const activityTimes: number[] = [];
  for (const t of allOpen) {
    const ts = t.openedAt?.getTime();
    if (ts) activityTimes.push(ts);
  }
  for (const it of fullPnl?.realized.items ?? []) {
    const ms = it.closedAt ? Date.parse(it.closedAt) : NaN;
    if (!Number.isNaN(ms)) activityTimes.push(ms);
  }
  const memSeen = activity.lastSeenAt(user.id);
  const latestKnown = Math.max(memSeen ?? 0, activityTimes.length ? Math.max(...activityTimes) : 0);
  const lastSeenAt = latestKnown > 0 ? new Date(latestKnown).toISOString() : null;
  const { winners, ...split } = splitResults(tradeResults(pnl));

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: String(user.role),
    traderType: user.traderType ? String(user.traderType) : null,
    riskLevel: String(user.riskLevel),
    createdAt: user.createdAt.toISOString(),
    active: activity.isActive(user.id, now),
    lastSeenAt,
    autoPilot: autoPilotOf(user, allOpen),
    realizedPnl: round(pnl?.realized.total ?? 0),
    unrealizedPnl: pnl?.openEstimated.total === null || pnl?.openEstimated.total === undefined ? null : round(pnl.openEstimated.total),
    wins: pnl?.realized.wins ?? 0,
    losses: pnl?.realized.losses ?? 0,
    openPositions: open.length,
    invested,
    watchlistCount: watchlist.length,
    topPositions: open.slice(0, 6).map((t) => ({
      symbol: t.underlyingSymbol,
      strategy: String(t.strategy),
      tradeState: String(t.tradeState),
      monitorStatus: String(t.monitorStatus),
      atRisk: round(num(t.maxLoss)),
    })),
    ...split,
    topWinners: winners.slice(0, TOP_WINNERS_PER_USER),
  };
}

/** The P&L dashboard cut to trades entered since `since`; what it leaves out is added to `excluded`. Pure. */
export function periodPnl(pnl: PnlDashboard, since: Date, excluded?: ExcludedTotals): PnlDashboard {
  const realizedItems = pnl.realized.items.filter((it) => inPeriod(it.enteredAt, since));
  const openItems = pnl.openEstimated.items.filter((it) => inPeriod(it.enteredAt, since));
  if (excluded) {
    const droppedRealized = pnl.realized.items.filter((it) => !inPeriod(it.enteredAt, since));
    const droppedOpen = pnl.openEstimated.items.filter((it) => !inPeriod(it.enteredAt, since));
    excluded.trades += new Set([...droppedRealized, ...droppedOpen].map((it) => it.id)).size;
    excluded.realizedPnl = round(excluded.realizedPnl + droppedRealized.reduce((s, it) => s + it.realized, 0));
    excluded.unrealizedPnl = round(excluded.unrealizedPnl + droppedOpen.reduce((s, it) => s + (it.pnl ?? 0), 0));
  }
  const closed = realizedItems.filter((it) => it.closed);
  return {
    ...pnl,
    realized: {
      ...pnl.realized,
      items: realizedItems,
      total: round(realizedItems.reduce((s, it) => s + it.realized, 0)),
      closedCount: closed.length,
      wins: closed.filter((it) => it.realized > 0).length,
      losses: closed.filter((it) => it.realized <= 0).length,
    },
    openEstimated: {
      ...pnl.openEstimated,
      items: openItems,
      total: openItems.some((it) => it.pnl !== null) ? round(openItems.reduce((s, it) => s + (it.pnl ?? 0), 0)) : null,
      unavailable: openItems.filter((it) => it.pnl === null).length,
    },
  };
}

export interface AdminUsersOverview {
  users: AdminUserCard[];
  summary: {
    totalUsers: number;
    activeNow: number;
    autoPilotOn: number;
    totalOpenPositions: number;
    totalInvested: number;
    totalRealizedPnl: number;
    totalUnrealizedPnl: number;
    /** Every trade in profit across all users, and every trade in loss (negative): together they make the net. */
    grossProfit: number;
    grossLoss: number;
    winningTrades: number;
    losingTrades: number;
    /** Users whose total (realized + unrealized) is above zero. */
    profitableUsers: number;
    /** Best trades on the board, best first - at most TOP_WINNERS_PER_USER from any one user. */
    topWinners: Array<TradeResult & { userId: string; userName: string }>;
  };
  /** Period view: only trades entered at or after this time (null = all time). */
  since: string | null;
  /** What the period view leaves out - shown on the board so earlier results are never hidden silently. */
  excluded: ExcludedTotals | null;
  asOf: string;
}

/** The whole grid: every user's live card + a board-level summary, optionally for trades entered since `since`. */
export async function getLiveUsersOverview(options: { since?: Date | null } = {}): Promise<AdminUsersOverview> {
  const since = options.since ?? null;
  const users = await userRepository.findAll();
  const now = Date.now();
  const excluded: ExcludedTotals | null = since ? { trades: 0, realizedPnl: 0, unrealizedPnl: 0 } : null;
  const cards = await Promise.all(users.map((u) => cardFor(u, now, since, excluded ?? undefined)));
  return {
    users: cards,
    summary: {
      totalUsers: cards.length,
      activeNow: cards.filter((c) => c.active).length,
      autoPilotOn: cards.filter((c) => c.autoPilot.enabled).length,
      totalOpenPositions: cards.reduce((s, c) => s + c.openPositions, 0),
      totalInvested: round(cards.reduce((s, c) => s + c.invested, 0)),
      totalRealizedPnl: round(cards.reduce((s, c) => s + c.realizedPnl, 0)),
      totalUnrealizedPnl: round(cards.reduce((s, c) => s + (c.unrealizedPnl ?? 0), 0)),
      grossProfit: round(cards.reduce((s, c) => s + c.grossProfit, 0)),
      grossLoss: round(cards.reduce((s, c) => s + c.grossLoss, 0)),
      winningTrades: cards.reduce((s, c) => s + c.winningTrades, 0),
      losingTrades: cards.reduce((s, c) => s + c.losingTrades, 0),
      profitableUsers: cards.filter((c) => c.realizedPnl + (c.unrealizedPnl ?? 0) > 0).length,
      topWinners: cards
        .flatMap((c) => c.topWinners.map((w) => ({ ...w, userId: c.id, userName: c.name || c.email })))
        .sort((a, b) => b.pnl - a.pnl)
        .slice(0, TOP_WINNERS_BOARD),
    },
    since: since ? since.toISOString() : null,
    excluded,
    asOf: new Date(now).toISOString(),
  };
}

export interface AdminUserDetail extends AdminUserCard {
  pnl: Awaited<ReturnType<typeof getPnlDashboard>> | null;
  positions: unknown;
  watchlist: Array<{ symbol: string; strategy: string; addedAt: string }>;
  /** The watchlist as the user sees it: live radar status, changes since added, who added it and why. Null if unavailable. */
  watchlistLive: Awaited<ReturnType<typeof watchlistService.list>> | null;
  /** The account's settings that shape what it is offered and bought. */
  settings: { preferredMarkets: string[]; accountCapital: number | null; maxRiskPerTradePercent: number; minConfidence: number; maxRisk: string };
  /** What auto-pilot is doing for this account right now. */
  autoPilotDetail: {
    enabled: boolean;
    /** COMPUTED (the app's own analysis) or INDICATOR (indicators only). */
    mode: "COMPUTED" | "INDICATOR";
    horizonDays: number;
    /** Options shown Ready today are bought, whatever the past verdicts say (VALIDATION_GATE=TODAY). */
    buysReadyToday: boolean;
    /** Strategies proven for this account's holding period, per market. */
    proven: { INDEX: string[]; STOCK: string[] };
    symbols: string[] | null;
    managedIds: string[];
    today: { realized: number; lossLimit: number | null };
    /** Setups it won't re-buy yet, and until when. */
    blocked: Array<{ key: string; until: string }>;
    /** Open experiment trades (e.g. GAP_FADE) and their rule state, by trade id. */
    experiments: Array<{ tradeId: string; name: string; symbol: string; optionType: string; stop: number }>;
    autoWatched: number;
  };
}

/** The full detail page for one user: their card, full P&L dashboard, every locked trade, and watchlist. */
export async function getUserDetail(userId: string): Promise<AdminUserDetail | null> {
  const user = await userRepository.findById(userId);
  if (!user) return null;
  const now = Date.now();
  const cfg = readConfig(user);
  const horizonDays = horizonForTraderType(user.traderType);
  const [card, pnl, positions, watchlist, watchlistLive, proven] = await Promise.all([
    cardFor(user, now),
    getPnlDashboard(userId).catch(() => null),
    listLockedTrades(userId, { filter: "ALL", sort: "latest", page: 1, pageSize: 100 } as ListTradesQuery)
      .then(async (list) => ({ ...list, items: await withAutoPilotLevels(userId, list.items) }))
      .catch(() => null),
    watchlistRepository.listForUser(userId).catch(() => []),
    watchlistService.list(userId).catch(() => null),
    getProvenStrategies(horizonDays).catch(() => null),
  ]);
  const istToday = new Date(now + 330 * 60_000).toISOString().slice(0, 10);
  const limit = dailyLossLimit(user.accountCapital);
  return {
    ...card,
    pnl,
    positions,
    watchlist: watchlist.map((w) => ({ symbol: w.underlyingSymbol, strategy: String(w.strategy), addedAt: w.createdAt.toISOString() })),
    watchlistLive,
    settings: {
      preferredMarkets: user.preferredMarkets,
      accountCapital: user.accountCapital ?? null,
      maxRiskPerTradePercent: user.maxRiskPerTradePercent,
      minConfidence: user.minConfidence,
      maxRisk: user.maxRisk,
    },
    autoPilotDetail: {
      enabled: cfg.enabled,
      mode: cfg.mode,
      horizonDays,
      buysReadyToday: validationGateMode() === "TODAY",
      proven: { INDEX: [...(proven?.INDEX ?? [])].sort(), STOCK: [...(proven?.STOCK ?? [])].sort() },
      symbols: cfg.symbols ? [...cfg.symbols] : null,
      managedIds: cfg.managedIds,
      today: { realized: cfg.day?.day === istToday ? cfg.day.realized : 0, lossLimit: Number.isFinite(limit) ? limit : null },
      blocked: Object.entries(cfg.blocked)
        .filter(([, until]) => until > now)
        .sort((a, b) => a[1] - b[1])
        .map(([key, until]) => ({ key, until: new Date(until).toISOString() })),
      experiments: Object.entries(cfg.experiments).map(([tradeId, e]) => ({ tradeId, name: e.name, symbol: e.symbol, optionType: e.optionType, stop: e.stop })),
      autoWatched: Object.keys(cfg.watch).length,
    },
  };
}
