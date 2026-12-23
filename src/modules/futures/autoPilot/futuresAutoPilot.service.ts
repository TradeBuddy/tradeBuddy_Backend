import type { Prisma } from "@prisma/client";
import { prisma } from "../../../config/database.js";
import { logger } from "../../../utils/logger.js";
import { isIndianMarketOpen } from "../../../utils/marketHours.js";
import { isEnabled } from "../../../services/featureFlags.service.js";
import { getActive } from "../../../services/engineConfig.service.js";
import { sectorOf } from "../../../services/sector.service.js";
import { PAPER_CONFIG_KEY, type PaperConfig } from "../configurations/paper.config.js";
import { RADAR_CONFIG_KEY, type RadarConfig } from "../configurations/radar.config.js";
import { SIGNALS_CONFIG_KEY, type SignalsConfig } from "../configurations/signals.config.js";
import { getQuoteByKey } from "../services/futuresMarketData.service.js";
import { eligibilityOf, exposureGroupOf } from "../services/futuresRadar.service.js";
import * as paper from "../services/futuresPaper.service.js";
import type { FuturesPrediction } from "../types/radar.types.js";

/**
 * Futures paper auto-pilot. PAPER ONLY: every order goes through futuresPaper.service (the user's separate Futures
 * paper account) and nothing here can reach a broker.
 *
 * It is on for users who switched Auto trading on (tradeAlertPrefs.autoPilotEnabled), unless they set the futures switch
 * (futuresAutoPilotEnabled) themselves - that one then decides. Each market-data cycle it:
 *  - enters each live Futures Radar signal (a SIGNAL row, i.e. READY) once, with a
 *    MARKET order when the price is inside the signal's entry zone and before its entry window ends. Its stop is the
 *    signal's stop and its target the one the signal is scored on (exit policy, default T2);
 *    RESEARCH setups (strategy not validated yet) only if the user also opted into those, labelled as research.
 *  - sizes from the practice account's own money and limits (paper config: risk per trade, margin, open positions, daily /
 *    weekly loss), one position per correlated group. Not from the user's real capital: a futures lot rarely fits that,
 *    so nothing was ever traded (owner, 2026-12-23). Zero lots = no trade (never "minimum one lot").
 *  - exits: stop / target / intraday square-off / expiry are done by the paper monitor; this adds the time exit at the
 *    signal's deadline for swing and positional trades.
 * One try per signal per user: the order's clientOrderId is `auto-<signal id>`, so a retry can never double-buy.
 */

export const AUTO_PREFIX = "auto-";
const MAX_AGE_MS = 7 * 86_400_000; // swing / positional entry windows are days at most

export interface FuturesAutoPilotPrefs {
  enabled: boolean;
  includeResearch: boolean;
}

export function readPrefs(raw: unknown): FuturesAutoPilotPrefs {
  const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return { enabled: typeof p.futuresAutoPilotEnabled === "boolean" ? p.futuresAutoPilotEnabled : p.autoPilotEnabled === true, includeResearch: p.futuresAutoPilotResearch === true };
}

export interface EntryInput {
  side: "BUY" | "SELL";
  entryMin: number;
  entryMax: number;
  validUntil: number | null;
  isFinal: boolean;
  bid: number | null;
  ask: number | null;
  fresh: boolean;
}

export type EntryDecision = { action: "ENTER"; price: number } | { action: "WAIT"; reason: string } | { action: "DONE"; reason: string };

/** Enter only at a price inside the signal's entry zone (BUY pays the ask, SELL gets the bid), inside its window. */
export function entryDecision(x: EntryInput, now: number): EntryDecision {
  if (x.isFinal) return { action: "DONE", reason: "the signal already ended" };
  if (x.validUntil !== null && now > x.validUntil) return { action: "DONE", reason: "the entry window ended before the price came into the zone" };
  if (!x.fresh) return { action: "WAIT", reason: "the quote is not fresh" };
  const price = x.side === "BUY" ? x.ask : x.bid;
  if (price === null || !(price > 0)) return { action: "WAIT", reason: "no executable price in the book" };
  const lo = Math.min(x.entryMin, x.entryMax);
  const hi = Math.max(x.entryMin, x.entryMax);
  if (price < lo || price > hi) return { action: "WAIT", reason: `price ${price.toFixed(2)} outside the entry zone ${lo.toFixed(2)}-${hi.toFixed(2)}` };
  return { action: "ENTER", price };
}

/** The target the signal is scored on: FULL_T1/T2/T3 use that target; other policies use T2 (the default policy). */
export function targetFor(row: { target1: number; target2: number; target3: number }, exitPolicy: unknown): number {
  const kind = (exitPolicy as { kind?: string } | null)?.kind;
  return kind === "FULL_T1" ? row.target1 : kind === "FULL_T3" ? row.target3 : row.target2;
}

/** Swing / positional time exit: the signal's own deadline. Intraday is squared off by the paper monitor. */
export function timeExitDue(profile: string, horizonEndsAt: number, now: number): boolean {
  return profile !== "INTRADAY" && now >= horizonEndsAt;
}

const n = (v: Prisma.Decimal | number | null | undefined) => (v === null || v === undefined ? 0 : Number(v));

/** Last skip reason per user + signal, for the status panel (memory only - it's a hint, not a record). */
const lastSkip = new Map<string, { at: string; reason: string }>();

/** The practice account's money and risk per trade; a user without an account yet gets the default one on the first order. */
async function practiceSizing(userId: string, cfg: PaperConfig): Promise<{ capital: number; riskPct: number }> {
  const account = await prisma.futuresPaperAccount.findUnique({ where: { userId }, select: { startingCapital: true } });
  return { capital: account ? Number(account.startingCapital) : cfg.defaultCapital, riskPct: cfg.riskPerTradePct };
}

async function enabledUsers() {
  const rows = await prisma.user.findMany({
    where: { OR: [{ tradeAlertPrefs: { path: ["futuresAutoPilotEnabled"], equals: true } }, { tradeAlertPrefs: { path: ["autoPilotEnabled"], equals: true } }] },
    select: { id: true, tradeAlertPrefs: true },
  });
  return rows.map((u) => ({ id: u.id, prefs: readPrefs(u.tradeAlertPrefs) })).filter((u) => u.prefs.enabled);
}

export async function runFuturesAutoPilot(now = Date.now()): Promise<{ entered: number; skipped: number; timeExits: number }> {
  const out = { entered: 0, skipped: 0, timeExits: 0 };
  if (!(await isEnabled("FUTURES_PAPER_TRADING_ENABLED")) || !(await isEnabled("FUTURES_PREDICTION_ENABLED"))) return out;
  if (!isIndianMarketOpen(new Date(now))) return out;

  // Time exits first (they free slots), for positions the auto-pilot opened - whether or not it's still switched on.
  const autoOrders = await prisma.futuresPaperOrder.findMany({
    where: { clientOrderId: { startsWith: AUTO_PREFIX }, intent: "OPEN", positionId: { not: null } },
    select: { userId: true, positionId: true, predictionId: true },
  });
  if (autoOrders.length) {
    const open = await prisma.futuresPaperPosition.findMany({ where: { id: { in: autoOrders.map((o) => o.positionId!) }, status: "OPEN" }, select: { id: true, userId: true, predictionId: true } });
    const preds = new Map((await prisma.futuresPrediction.findMany({ where: { id: { in: open.map((p) => p.predictionId).filter((x): x is string => !!x) } }, select: { id: true, profile: true, horizonEndsAt: true } })).map((p) => [p.id, p]));
    for (const p of open) {
      const pred = p.predictionId ? preds.get(p.predictionId) : undefined;
      if (!pred || !timeExitDue(pred.profile, pred.horizonEndsAt.getTime(), now)) continue;
      try {
        await paper.closePosition(p.userId, p.id, "TIME_EXIT (signal deadline)", now);
        out.timeExits++;
      } catch (error) {
        logger.warn({ error, positionId: p.id }, "Futures auto-pilot: time exit failed");
      }
    }
  }

  const users = await enabledUsers();
  if (users.length === 0) return out;
  const signals = await prisma.futuresPrediction.findMany({
    where: { track: { in: ["SIGNAL", "RESEARCH"] }, predictedAt: { gte: new Date(now - MAX_AGE_MS) }, validUntil: { gte: new Date(now) }, evaluation: { isFinal: false } },
    include: { evaluation: { select: { isFinal: true } } },
    orderBy: { predictedAt: "asc" },
  });
  if (signals.length === 0) return out;
  const radar = (await getActive<RadarConfig>(RADAR_CONFIG_KEY)).payload;
  const paperCfg = (await getActive<PaperConfig>(PAPER_CONFIG_KEY)).payload;
  const signalCfg = (await getActive<SignalsConfig>(SIGNALS_CONFIG_KEY).catch(() => null))?.payload ?? null;
  const quotes = new Map<string, Awaited<ReturnType<typeof getQuoteByKey>>>();
  const quoteOf = async (key: string) => {
    if (!quotes.has(key)) quotes.set(key, await getQuoteByKey(key, now).catch(() => null));
    return quotes.get(key) ?? null;
  };

  for (const user of users) {
    const sizing = await practiceSizing(user.id, paperCfg);
    for (const s of signals) {
      if (s.track === "RESEARCH" && !user.prefs.includeResearch) continue;
      const clientOrderId = `${AUTO_PREFIX}${s.id}`;
      const skip = (reason: string) => { out.skipped++; lastSkip.set(`${user.id}:${s.id}`, { at: new Date(now).toISOString(), reason }); };
      try {
        if (await prisma.futuresPaperOrder.findUnique({ where: { userId_clientOrderId: { userId: user.id, clientOrderId } }, select: { id: true } })) continue;
        const quote = await quoteOf(s.instrumentKey);
        if (!quote) { skip("no live quote"); continue; }
        const d = entryDecision({ side: s.signal as "BUY" | "SELL", entryMin: n(s.entryMin), entryMax: n(s.entryMax), validUntil: s.validUntil?.getTime() ?? null,
          isFinal: s.evaluation?.isFinal ?? false, bid: quote.bid, ask: quote.ask, fresh: quote.fresh }, now);
        if (d.action !== "ENTER") { skip(d.reason); continue; }
        // Same sizing and limits as the radar card, on this user's open paper positions and P&L right now.
        const openRows = await prisma.futuresPaperPosition.findMany({ where: { userId: user.id, status: "OPEN" }, select: { underlying: true, direction: true, segment: true } });
        const openPositions = openRows.map((o) => ({ ...o, group: exposureGroupOf({ segment: o.segment, sector: sectorOf(o.underlying) ?? null, underlying: o.underlying }) }));
        const pnl = await paper.paperPnlWindows(user.id, now).catch(() => null);
        const payload = s.payload as unknown as FuturesPrediction;
        const eligibility = eligibilityOf({ ...payload, signal: s.signal as FuturesPrediction["signal"] }, {
          capital: sizing.capital, riskPct: sizing.riskPct, paper: paperCfg, killSwitch: radar.risk.killSwitch, openPositions, todayPnl: pnl?.today ?? null, weekPnl: pnl?.week ?? null,
        });
        const lots = eligibility.permittedLots ?? 0;
        if (lots < 1) { skip(eligibility.reasons.join("; ") || "no lots fit your limits"); continue; }
        const target = targetFor({ target1: n(s.target1), target2: n(s.target2), target3: n(s.target3) }, s.exitPolicy ?? signalCfg?.exitPolicy);
        const { order } = await paper.placeOrder(user.id, { clientOrderId, instrumentKey: s.instrumentKey, side: s.signal as "BUY" | "SELL", lots, orderType: "MARKET", stopLoss: n(s.stopLoss), target, predictionId: s.id }, now);
        if (order.status === "FILLED" || order.status === "PARTIALLY_FILLED") out.entered++;
        else skip(order.rejectReason ?? order.status);
      } catch (error) {
        skip(error instanceof Error ? error.message : String(error));
        logger.warn({ error, userId: user.id, signalId: s.id }, "Futures auto-pilot: entry failed");
      }
    }
  }
  return out;
}

// --- user settings + status -----------------------------------------------------------------------------------------

export async function getStatus(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { tradeAlertPrefs: true } });
  const prefs = readPrefs(user?.tradeAlertPrefs);
  const sizing = await practiceSizing(userId, (await getActive<PaperConfig>(PAPER_CONFIG_KEY)).payload);
  const orders = await prisma.futuresPaperOrder.findMany({ where: { userId, clientOrderId: { startsWith: AUTO_PREFIX } }, orderBy: { createdAt: "desc" }, take: 30 });
  const tracks = new Map((await prisma.futuresPrediction.findMany({ where: { id: { in: orders.map((o) => o.predictionId).filter((x): x is string => !!x) } }, select: { id: true, track: true, profile: true } })).map((p) => [p.id, p]));
  const positions = new Map((await prisma.futuresPaperPosition.findMany({ where: { id: { in: orders.map((o) => o.positionId).filter((x): x is string => !!x) } }, select: { id: true, status: true, exitReason: true, realizedPnl: true } })).map((p) => [p.id, p]));
  const waiting = [...lastSkip.entries()].filter(([k]) => k.startsWith(`${userId}:`)).slice(-10).map(([k, v]) => ({ signalId: k.split(":")[1], ...v }));
  return {
    ...prefs,
    paperOnly: true as const,
    capital: sizing.capital,
    riskPerTradePct: sizing.riskPct,
    trades: orders.map((o) => {
      const pos = o.positionId ? positions.get(o.positionId) : undefined;
      const pred = o.predictionId ? tracks.get(o.predictionId) : undefined;
      return {
        orderId: o.id, at: o.createdAt.toISOString(), symbol: o.tradingSymbol, side: o.side, lots: o.lots, status: o.status, rejectReason: o.rejectReason,
        fillPrice: o.avgFillPrice === null ? null : Number(o.avgFillPrice), stopLoss: o.stopLoss === null ? null : Number(o.stopLoss), target: o.target === null ? null : Number(o.target),
        research: pred?.track === "RESEARCH", profile: pred?.profile ?? null,
        position: pos ? { status: pos.status, exitReason: pos.exitReason, realizedPnl: pos.realizedPnl === null ? null : Number(pos.realizedPnl) } : null,
      };
    }),
    waiting,
  };
}

export async function setPrefs(userId: string, patch: Partial<FuturesAutoPilotPrefs>) {
  await prisma.$transaction(async (t) => {
    const user = await t.user.findUnique({ where: { id: userId }, select: { tradeAlertPrefs: true } });
    const current = (user?.tradeAlertPrefs && typeof user.tradeAlertPrefs === "object" ? user.tradeAlertPrefs : {}) as Record<string, unknown>;
    const next = { ...current };
    if (patch.enabled !== undefined) next.futuresAutoPilotEnabled = patch.enabled;
    if (patch.includeResearch !== undefined) next.futuresAutoPilotResearch = patch.includeResearch;
    await t.user.update({ where: { id: userId }, data: { tradeAlertPrefs: next as Prisma.InputJsonValue } });
  });
  return getStatus(userId);
}
