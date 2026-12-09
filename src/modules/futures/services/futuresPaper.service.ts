import { Prisma } from "@prisma/client";
import { prisma } from "../../../config/database.js";
import { logger } from "../../../utils/logger.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../../utils/errors.js";
import { isIndianMarketOpen, istDateKey } from "../../../utils/marketHours.js";
import { isEnabled } from "../../../services/featureFlags.service.js";
import { getActive } from "../../../services/engineConfig.service.js";
import { sectorOf } from "../../../services/sector.service.js";
import { roundMoney } from "../calculations/core.js";
import { orderCharges } from "../calculations/charges.js";
import { accountView, entryChecks, entrySide, estimatedMargin, executableExit, exitSide, fillFromDepth, intradaySquareOffDue, openPnl, protectiveExit, restingExit, sign, type Check, type Direction, type Side } from "../calculations/paper.js";
import * as repo from "../repositories/futuresInstrument.repository.js";
import { PAPER_CONFIG_KEY, paperConfig, type PaperConfig } from "../configurations/paper.config.js";
import { RADAR_CONFIG_KEY, type RadarConfig } from "../configurations/radar.config.js";
import { getQuoteByKey } from "./futuresMarketData.service.js";
import { listContracts } from "./futuresContracts.service.js";
import { tradingDaysToExpiry } from "./futuresRadar.service.js";
import type { FuturesQuoteDto } from "../types/marketData.types.js";

/**
 * Independent Futures paper account (spec Part K) - separate tables, separate balances; options paper trading is
 * never read or changed. All writes are transactional; order placement is idempotent on (user, clientOrderId).
 */

type Tx = Prisma.TransactionClient;
const n = (v: Prisma.Decimal | number | null | undefined): number => (v === null || v === undefined ? 0 : Number(v));
const tx = <T>(fn: (t: Tx) => Promise<T>) => prisma.$transaction(fn, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

async function cfgs(): Promise<{ paper: PaperConfig; charges: RadarConfig["charges"] }> {
  void paperConfig;
  const [paper, radar] = await Promise.all([getActive<PaperConfig>(PAPER_CONFIG_KEY), getActive<RadarConfig>(RADAR_CONFIG_KEY)]);
  return { paper: paper.payload, charges: radar.payload.charges };
}

const book = (q: FuturesQuoteDto) => ({ bids: q.depth.buy, asks: q.depth.sell });

async function ensureAccount(t: Tx | typeof prisma, userId: string, capital: number) {
  const existing = await t.futuresPaperAccount.findUnique({ where: { userId } });
  if (existing) return existing;
  return t.futuresPaperAccount.create({ data: { userId, startingCapital: capital, cash: capital } });
}

interface Marked {
  position: Awaited<ReturnType<typeof prisma.futuresPaperPosition.findMany>>[number];
  quote: FuturesQuoteDto | null;
  mark: number | null;
}

async function markPositions(positions: Marked["position"][], now: number): Promise<Marked[]> {
  return Promise.all(positions.map(async (position) => {
    const quote = await getQuoteByKey(position.instrumentKey, now);
    return { position, quote, mark: quote ? executableExit(position.direction as Direction, quote) : null };
  }));
}

function viewOf(cash: number, marked: Marked[]) {
  return accountView(cash, marked.map(({ position, mark }) => ({
    direction: position.direction as Direction, quantity: position.quantity, settlementRef: n(position.settlementRef),
    blockedMargin: n(position.blockedMargin), mark, notionalPrice: n(position.avgEntryPrice),
  })));
}

async function todayLedgerSum(t: Tx | typeof prisma, accountId: string, now: number): Promise<number> {
  const start = new Date(Date.parse(`${istDateKey(new Date(now))}T00:00:00+05:30`));
  const rows = await t.futuresPaperLedger.findMany({ where: { accountId, createdAt: { gte: start }, type: { in: ["SETTLEMENT", "REALIZED", "CHARGES"] } }, select: { amount: true } });
  return rows.reduce((s, r) => s + n(r.amount), 0);
}

// --- account ------------------------------------------------------------------------------------------------------

/**
 * Paper P&L for the radar's circuit breakers: today and this week (Monday 00:00 IST onward), each realised (ledger)
 * plus unrealised on open positions. No account = 0.
 */
export async function paperPnlWindows(userId: string, now = Date.now()): Promise<{ today: number; week: number }> {
  const account = await prisma.futuresPaperAccount.findUnique({ where: { userId } });
  if (!account) return { today: 0, week: 0 };
  const open = await prisma.futuresPaperPosition.findMany({ where: { accountId: account.id, status: "OPEN" } });
  const view = viewOf(n(account.cash), open.length ? await markPositions(open, now) : []);
  const todayKey = istDateKey(new Date(now));
  const dow = (new Date(`${todayKey}T00:00:00Z`).getUTCDay() + 6) % 7; // 0 = Monday
  const weekStart = new Date(Date.parse(`${todayKey}T00:00:00+05:30`) - dow * 86_400_000);
  const rows = await prisma.futuresPaperLedger.findMany({ where: { accountId: account.id, createdAt: { gte: weekStart }, type: { in: ["SETTLEMENT", "REALIZED", "CHARGES"] } }, select: { amount: true } });
  return { today: roundMoney((await todayLedgerSum(prisma, account.id, now)) + view.unrealized), week: roundMoney(rows.reduce((s, r) => s + n(r.amount), 0) + view.unrealized) };
}

export async function getAccount(userId: string, now = Date.now()) {
  const { paper } = await cfgs();
  const account = await ensureAccount(prisma, userId, paper.defaultCapital);
  const open = await prisma.futuresPaperPosition.findMany({ where: { accountId: account.id, status: "OPEN" }, orderBy: { openedAt: "desc" } });
  const marked = await markPositions(open, now);
  const view = viewOf(n(account.cash), marked);
  const closed = await prisma.futuresPaperPosition.aggregate({ where: { accountId: account.id, status: "CLOSED" }, _sum: { realizedPnl: true, charges: true }, _count: true });
  const today = (await todayLedgerSum(prisma, account.id, now)) + view.unrealized;
  return {
    account: {
      startingCapital: n(account.startingCapital), ...view, chargesPaid: n(account.chargesPaid), todayPnl: roundMoney(today),
      closedTrades: closed._count, realizedGross: roundMoney(n(closed._sum.realizedPnl)), lastSettledDate: account.lastSettledDate,
      marginNote: `Margin is an estimate (${paper.marginPercent.INDEX}% index / ${paper.marginPercent.STOCK}% stock of notional) - no broker margin API yet.`,
    },
    positions: marked.map(({ position: p, quote, mark }) => ({
      id: p.id, underlying: p.underlying, tradingSymbol: p.tradingSymbol, instrumentKey: p.instrumentKey, segment: p.segment, expiry: p.expiry,
      direction: p.direction, lots: p.quantity / p.lotSize, quantity: p.quantity, lotSize: p.lotSize, avgEntryPrice: n(p.avgEntryPrice),
      stopLoss: n(p.stopLoss), target: p.target === null ? null : n(p.target), mark, ltp: quote?.ltp ?? null,
      openPnl: mark === null ? null : roundMoney(openPnl(p.direction as Direction, mark, n(p.settlementRef), p.quantity)),
      settledPnl: n(p.settledPnl), totalPnl: mark === null ? null : roundMoney(n(p.settledPnl) + openPnl(p.direction as Direction, mark, n(p.settlementRef), p.quantity)),
      charges: n(p.charges), blockedMargin: n(p.blockedMargin), openedAt: p.openedAt.toISOString(), predictionId: p.predictionId,
      tradingDaysToExpiry: tradingDaysToExpiry(p.expiry, now),
    })),
  };
}

export async function resetAccount(userId: string, capital: number) {
  if (!(capital >= 10_000 && capital <= 1e10)) throw new BadRequestError("Capital must be between ₹10,000 and ₹1,000 crore");
  const { paper } = await cfgs();
  await tx(async (t) => {
    const account = await ensureAccount(t, userId, paper.defaultCapital);
    const open = await t.futuresPaperPosition.count({ where: { accountId: account.id, status: "OPEN" } });
    if (open > 0) throw new ConflictError("Close every open futures paper position before resetting the account");
    await t.futuresPaperOrder.updateMany({ where: { accountId: account.id, status: "PENDING" }, data: { status: "CANCELLED", rejectReason: "account reset" } });
    await t.futuresPaperAccount.update({ where: { id: account.id }, data: { startingCapital: capital, cash: capital } });
    await t.futuresPaperLedger.create({ data: { accountId: account.id, type: "RESET", amount: capital, note: `Account reset to ₹${capital}` } });
  });
  return getAccount(userId);
}

// --- orders -------------------------------------------------------------------------------------------------------

export interface PlaceOrderInput {
  clientOrderId: string;
  instrumentKey: string;
  side: Side;
  lots: number;
  orderType: "MARKET" | "LIMIT";
  limitPrice?: number | null;
  stopLoss: number | null;
  target?: number | null;
  predictionId?: string | null;
}

interface Evaluated {
  quote: FuturesQuoteDto;
  qty: number;
  expectedPrice: number | null;
  entryCharges: number;
  checks: Check[];
  requiredMargin: number;
  plannedRisk: number | null;
}

async function evaluateEntry(t: Tx | typeof prisma, userId: string, input: PlaceOrderInput, now: number, adjust?: { releaseMargin: number; positionsDelta: number; cashDelta: number }): Promise<Evaluated> {
  const { paper, charges } = await cfgs();
  const quote = await getQuoteByKey(input.instrumentKey, now);
  if (!quote) throw new BadRequestError("No live quote for this futures contract - it may not be one of the tracked months");
  const account = await ensureAccount(t, userId, paper.defaultCapital);
  const open = await t.futuresPaperPosition.findMany({ where: { accountId: account.id, status: "OPEN" } });
  const view = viewOf(n(account.cash) + (adjust?.cashDelta ?? 0), await markPositions(open, now));
  if (adjust) {
    view.blockedMargin -= adjust.releaseMargin;
    view.available += adjust.releaseMargin;
  }
  const qty = input.lots * quote.lotSize;
  const fill = fillFromDepth(input.side, qty, quote.lotSize, book(quote), input.orderType === "LIMIT" ? input.limitPrice ?? null : null);
  const expectedPrice = input.orderType === "MARKET" ? fill.avgPrice : input.limitPrice ?? null;
  const priceForChecks = expectedPrice ?? quote.ltp;
  const entryCharges = roundMoney(orderCharges(input.side, priceForChecks * qty, charges).total);
  const today = (await todayLedgerSum(t, account.id, now)) + view.unrealized;
  // V6 controls: exposure per instrument / sector, duplicate orders, weekly loss, drawdown, suspended strategies
  // A roll (positionsDelta < 0) closes the old contract of the same underlying in the same step - it doesn't count.
  const exposure = adjust && adjust.positionsDelta < 0 ? open.filter((p) => p.underlying !== quote.underlying) : open;
  const windowStart = new Date(now - paper.duplicateOrderWindowSeconds * 1000);
  const recentSameOrders = await t.futuresPaperOrder.count({ where: { accountId: account.id, instrumentKey: input.instrumentKey, side: input.side, createdAt: { gte: windowStart },
    clientOrderId: { not: input.clientOrderId }, status: { notIn: ["REJECTED", "CANCELLED"] } } });
  const week = (await paperPnlWindows(userId, now).catch(() => null))?.week;
  const strategyRow = input.predictionId ? await t.futuresPrediction.findUnique({ where: { id: input.predictionId }, select: { strategyId: true, profile: true } }).catch(() => null) : null;
  const { checks, requiredMargin, plannedRisk } = entryChecks({
    direction: input.side === "BUY" ? "LONG" : "SHORT", lots: input.lots, lotSize: quote.lotSize, segment: quote.segment,
    entryPrice: priceForChecks, stopLoss: input.stopLoss, target: input.target ?? null, quoteFresh: quote.fresh,
    marketOpen: isIndianMarketOpen(new Date(now)), tradingDaysToExpiry: tradingDaysToExpiry(quote.expiry, now), account: view,
    openPositions: open.length + (adjust?.positionsDelta ?? 0), todayPnl: today, entryCharges, cfg: paper,
    instrument: quote.underlying, sector: sectorOf(quote.underlying) ?? null,
    openExposure: exposure.map((p) => ({ instrument: p.underlying, sector: sectorOf(p.underlying) ?? null, direction: (p.direction === "SHORT" || p.direction === "SELL" ? "SHORT" : "LONG") as "LONG" | "SHORT" })),
    recentSameOrders, weekPnl: typeof week === "number" ? week : undefined, startingCapital: n(account.startingCapital),
    strategy: strategyRow ? { id: strategyRow.strategyId, profile: strategyRow.profile } : null,
  });
  if (input.orderType === "MARKET") checks.push({ check: "Liquidity", passed: fill.filledQty >= quote.lotSize, detail: fill.filledQty >= quote.lotSize ? `${fill.filledQty}/${qty} fillable from the visible book${fill.unfilledQty ? " - the rest would be cancelled" : ""}` : "not even one lot available in the visible book" });
  if (input.orderType === "LIMIT") checks.push({ check: "Limit price", passed: (input.limitPrice ?? 0) > 0, detail: input.limitPrice ? `limit ${input.limitPrice}` : "a limit order needs a limit price" });
  if (input.predictionId && (await isEnabled("FUTURES_PREDICTION_ENABLED"))) checks.push(await signalStillActionable(t, input, now));
  return { quote, qty, expectedPrice, entryCharges, checks, requiredMargin, plannedRisk };
}

/**
 * Spec §33: an order that claims to follow a radar signal is checked on the server, whatever the button showed - the
 * signal must exist for this contract and side, still be live (not closed / expired / invalidated) and inside its
 * entry validity window.
 */
export async function signalStillActionable(t: Tx | typeof prisma, input: PlaceOrderInput, now: number): Promise<{ check: string; passed: boolean; detail: string }> {
  const check = "Radar signal still actionable";
  const sig = await t.futuresPrediction.findUnique({ where: { id: input.predictionId! }, select: { instrumentKey: true, signal: true, validUntil: true, evaluation: { select: { isFinal: true, lifecycleStatus: true } } } });
  if (!sig) return { check, passed: false, detail: "unknown signal" };
  if (sig.instrumentKey !== input.instrumentKey || sig.signal !== input.side) return { check, passed: false, detail: `the signal is ${sig.signal} on another contract or side` };
  if (sig.evaluation?.isFinal) return { check, passed: false, detail: `the signal already ended (${sig.evaluation.lifecycleStatus.toLowerCase().replace(/_/g, " ")})` };
  if (sig.validUntil && now > sig.validUntil.getTime() && sig.evaluation?.lifecycleStatus !== "ACTIVE") return { check, passed: false, detail: `entry window ended at ${sig.validUntil.toISOString()}` };
  return { check, passed: true, detail: "live signal, inside its entry window" };
}

export async function previewOrder(userId: string, input: PlaceOrderInput, now = Date.now()) {
  const e = await evaluateEntry(prisma, userId, input, now);
  return {
    allowed: e.checks.every((c) => c.passed), checks: e.checks, expectedFillPrice: e.expectedPrice, quantity: e.qty,
    estimatedMargin: e.requiredMargin, estimatedEntryCharges: e.entryCharges, plannedRisk: e.plannedRisk,
    marginIsEstimate: true, marginSource: "ESTIMATED" as const,
  };
}

/** Verifies actual Upstox `/charges/margin` for a futures order when live broker verification is requested (V2.2 s9). */
export async function verifyFuturesLiveMargin(userId: string, input: PlaceOrderInput, now = Date.now()) {
  const e = await evaluateEntry(prisma, userId, input, now);
  const { verifyLiveMargin } = await import("../../../services/margin.service.js");
  return verifyLiveMargin(
    userId,
    [{ instrument_key: e.quote.instrumentKey, quantity: e.qty, transaction_type: input.side, product: "D", price: e.expectedPrice ?? undefined }],
    { plannedStopRisk: e.plannedRisk, historicalEstimate: e.requiredMargin }
  );
}

/** Opens a position from a fill (shared by market fills, limit fills and rolls). */
async function openFromFill(t: Tx, accountId: string, userId: string, quote: FuturesQuoteDto, side: Side, qty: number, price: number, stop: number, target: number | null, predictionId: string | null, charges: number, segmentCfg: PaperConfig) {
  const position = await t.futuresPaperPosition.create({
    data: {
      accountId, userId, instrumentKey: quote.instrumentKey, underlying: quote.underlying, tradingSymbol: quote.tradingSymbol, segment: quote.segment,
      expiry: quote.expiry, lotSize: quote.lotSize, direction: side === "BUY" ? "LONG" : "SHORT", quantity: qty, avgEntryPrice: price,
      settlementRef: price, stopLoss: stop, target, blockedMargin: estimatedMargin(price, qty, quote.segment, segmentCfg), charges,
      status: "OPEN", highestPrice: price, lowestPrice: price, predictionId,
    },
  });
  await t.futuresPaperAccount.update({ where: { id: accountId }, data: { cash: { decrement: charges }, chargesPaid: { increment: charges } } });
  await t.futuresPaperLedger.create({ data: { accountId, type: "CHARGES", amount: -charges, positionId: position.id, note: `${side} ${qty} ${quote.tradingSymbol} @ ${price.toFixed(2)}` } });
  return position;
}

export async function placeOrder(userId: string, input: PlaceOrderInput, now = Date.now()) {
  const existing = await prisma.futuresPaperOrder.findUnique({ where: { userId_clientOrderId: { userId, clientOrderId: input.clientOrderId } } });
  if (existing) return { order: existing, duplicate: true };
  const { paper, charges } = await cfgs();
  try {
    const order = await tx(async (t) => {
      const account = await ensureAccount(t, userId, paper.defaultCapital);
      const e = await evaluateEntry(t, userId, input, now);
      const base = {
        accountId: account.id, userId, clientOrderId: input.clientOrderId, instrumentKey: input.instrumentKey, underlying: e.quote.underlying,
        tradingSymbol: e.quote.tradingSymbol, side: input.side, intent: "OPEN", orderType: input.orderType, lots: input.lots, quantity: e.qty,
        limitPrice: input.limitPrice ?? null, stopLoss: input.stopLoss, target: input.target ?? null, predictionId: input.predictionId ?? null,
      };
      const failed = e.checks.filter((c) => !c.passed);
      if (failed.length > 0) return t.futuresPaperOrder.create({ data: { ...base, status: "REJECTED", rejectReason: failed.map((c) => `${c.check}: ${c.detail}`).join("; ") } });
      const fill = fillFromDepth(input.side, e.qty, e.quote.lotSize, book(e.quote), input.orderType === "LIMIT" ? input.limitPrice ?? null : null);
      if (fill.filledQty === 0 || fill.avgPrice === null) {
        if (input.orderType === "LIMIT") return t.futuresPaperOrder.create({ data: { ...base, status: "PENDING" } });
        return t.futuresPaperOrder.create({ data: { ...base, status: "REJECTED", rejectReason: "No liquidity in the visible book" } });
      }
      const fees = roundMoney(orderCharges(input.side, fill.avgPrice * fill.filledQty, charges).total);
      const position = await openFromFill(t, account.id, userId, e.quote, input.side, fill.filledQty, fill.avgPrice, input.stopLoss!, input.target ?? null, input.predictionId ?? null, fees, paper);
      return t.futuresPaperOrder.create({
        data: {
          ...base, status: fill.unfilledQty > 0 ? "PARTIALLY_FILLED" : "FILLED", filledQty: fill.filledQty, avgFillPrice: fill.avgPrice, charges: fees,
          positionId: position.id, rejectReason: fill.unfilledQty > 0 ? `${fill.unfilledQty} unfilled - not enough in the visible book; remainder cancelled` : null,
        },
      });
    });
    return { order, duplicate: false };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const again = await prisma.futuresPaperOrder.findUnique({ where: { userId_clientOrderId: { userId, clientOrderId: input.clientOrderId } } });
      if (again) return { order: again, duplicate: true };
    }
    throw error;
  }
}

export async function cancelOrder(userId: string, orderId: string) {
  const res = await prisma.futuresPaperOrder.updateMany({ where: { id: orderId, userId, status: "PENDING" }, data: { status: "CANCELLED", rejectReason: "cancelled by user" } });
  if (res.count === 0) throw new NotFoundError("No pending order with that id");
  return prisma.futuresPaperOrder.findUnique({ where: { id: orderId } });
}

// --- closing ------------------------------------------------------------------------------------------------------

/** Exit price for the whole quantity: the visible book first; anything beyond it at the worst visible price (conservative). */
function exitPriceFor(direction: Direction, qty: number, lotSize: number, quote: FuturesQuoteDto): number | null {
  const side = exitSide(direction);
  const fill = fillFromDepth(side, qty, 1, book(quote));
  const levels = side === "SELL" ? quote.depth.buy : quote.depth.sell;
  const worst = levels.length ? (side === "SELL" ? Math.min(...levels.map((l) => l.price)) : Math.max(...levels.map((l) => l.price))) : executableExit(direction, quote);
  if (worst === null || worst === undefined) return null;
  void lotSize;
  const filled = fill.filledQty;
  const avg = fill.avgPrice ?? worst;
  return (avg * filled + worst * (qty - filled)) / qty;
}

async function closeInTx(t: Tx, positionId: string, exitPrice: number, reason: string, charges: RadarConfig["charges"]) {
  const p = await t.futuresPaperPosition.findUnique({ where: { id: positionId } });
  if (!p || p.status !== "OPEN") return null;
  const d = p.direction as Direction;
  const final = roundMoney(openPnl(d, exitPrice, n(p.settlementRef), p.quantity));
  const fees = roundMoney(orderCharges(exitSide(d), exitPrice * p.quantity, charges).total);
  const claimed = await t.futuresPaperPosition.updateMany({
    where: { id: p.id, status: "OPEN" },
    data: { status: "CLOSED", exitPrice, exitReason: reason, closedAt: new Date(), realizedPnl: roundMoney(n(p.settledPnl) + final), charges: { increment: fees } },
  });
  if (claimed.count === 0) return null; // closed concurrently
  await t.futuresPaperAccount.update({ where: { id: p.accountId }, data: { cash: { increment: final - fees }, chargesPaid: { increment: fees } } });
  await t.futuresPaperLedger.create({ data: { accountId: p.accountId, type: "REALIZED", amount: final, positionId: p.id, note: `${reason}: ${exitSide(d)} ${p.quantity} @ ${exitPrice.toFixed(2)}` } });
  await t.futuresPaperLedger.create({ data: { accountId: p.accountId, type: "CHARGES", amount: -fees, positionId: p.id } });
  await t.futuresPaperOrder.create({
    data: {
      accountId: p.accountId, userId: p.userId, clientOrderId: `close-${p.id}`, instrumentKey: p.instrumentKey, underlying: p.underlying, tradingSymbol: p.tradingSymbol,
      side: exitSide(d), intent: "CLOSE", orderType: "MARKET", lots: p.quantity / p.lotSize, quantity: p.quantity, status: "FILLED", filledQty: p.quantity,
      avgFillPrice: exitPrice, charges: fees, positionId: p.id, rejectReason: reason === "MANUAL" ? null : `auto: ${reason}`,
    },
  });
  return { positionId: p.id, exitPrice, reason, finalPnl: final, charges: fees };
}

export async function closePosition(userId: string, positionId: string, reason = "MANUAL", now = Date.now()) {
  const p = await prisma.futuresPaperPosition.findFirst({ where: { id: positionId, userId } });
  if (!p) throw new NotFoundError("Position not found");
  if (p.status !== "OPEN") throw new ConflictError("Position is already closed");
  const quote = await getQuoteByKey(p.instrumentKey, now);
  if (!quote) throw new BadRequestError("No live quote for this contract - can't close at a real price right now");
  const price = exitPriceFor(p.direction as Direction, p.quantity, p.lotSize, quote);
  if (price === null) throw new BadRequestError("No executable price in the book right now");
  const { charges } = await cfgs();
  const result = await tx((t) => closeInTx(t, p.id, price, reason, charges));
  if (!result) throw new ConflictError("Position is already closed");
  return result;
}

/** Closes a position and opens the same direction and size in the next month - only on request, never automatically. */
export async function rollPosition(userId: string, positionId: string, now = Date.now()) {
  const p = await prisma.futuresPaperPosition.findFirst({ where: { id: positionId, userId, status: "OPEN" } });
  if (!p) throw new NotFoundError("Open position not found");
  const contracts = await listContracts(now);
  const current = contracts.find((c) => c.instrumentKey === p.instrumentKey);
  const next = contracts.find((c) => c.underlying === p.underlying && c.contractMonth === (current?.contractMonth === "CURRENT" ? "NEXT" : "FAR"));
  if (!next) throw new BadRequestError("No next-month contract to roll into");
  const quote = await getQuoteByKey(p.instrumentKey, now);
  const nextQuote = await getQuoteByKey(next.instrumentKey, now);
  if (!quote || !nextQuote) throw new BadRequestError("Both contracts need live quotes to roll");
  const exitPrice = exitPriceFor(p.direction as Direction, p.quantity, p.lotSize, quote);
  if (exitPrice === null) throw new BadRequestError("No executable price to close the current contract");
  const d = p.direction as Direction;
  const side = entrySide(d);
  const nextFill = fillFromDepth(side, p.quantity, nextQuote.lotSize, book(nextQuote));
  if (nextFill.avgPrice === null || nextFill.filledQty !== p.quantity) throw new BadRequestError("Not enough liquidity in the next month's book to roll the full position");
  const shift = nextFill.avgPrice - exitPrice;
  const stop = n(p.stopLoss) + shift;
  const target = p.target === null ? null : n(p.target) + shift;
  const { paper, charges } = await cfgs();
  const lots = p.quantity / nextQuote.lotSize;
  const e = await evaluateEntry(prisma, userId, { clientOrderId: `roll-check-${p.id}`, instrumentKey: next.instrumentKey, side, lots, orderType: "MARKET", stopLoss: stop, target }, now,
    { releaseMargin: n(p.blockedMargin), positionsDelta: -1, cashDelta: openPnl(d, exitPrice, n(p.settlementRef), p.quantity) });
  const failed = e.checks.filter((c) => !c.passed && c.check !== "Expiry");
  if (failed.length > 0) throw new BadRequestError(`Roll refused - the next-month entry fails: ${failed.map((c) => `${c.check}: ${c.detail}`).join("; ")}`);
  return tx(async (t) => {
    const closed = await closeInTx(t, p.id, exitPrice, "ROLLOVER", charges);
    if (!closed) throw new ConflictError("Position closed meanwhile");
    const fees = roundMoney(orderCharges(side, nextFill.avgPrice! * p.quantity, charges).total);
    const opened = await openFromFill(t, p.accountId, userId, nextQuote, side, p.quantity, nextFill.avgPrice!, stop, target, p.predictionId, fees, paper);
    return { closed, openedPositionId: opened.id, calendarShift: roundMoney(shift) };
  });
}

// --- monitor (worker) ---------------------------------------------------------------------------------------------

const istMinutes = (now: number) => {
  const d = new Date(now + 5.5 * 3_600_000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};

/** One monitor pass: pending limit orders, stops/targets, expiry square-off, daily settlement. */
export async function monitorPaper(now = Date.now()): Promise<{ closed: number; filled: number; settled: number }> {
  const out = { closed: 0, filled: 0, settled: 0 };
  if (!(await isEnabled("FUTURES_PAPER_TRADING_ENABLED"))) return out;
  const { paper, charges } = await cfgs();
  const today = istDateKey(new Date(now));
  const [hh, mm] = paper.expirySquareOffIst.split(":").map(Number);
  const open = await prisma.futuresPaperPosition.findMany({ where: { status: "OPEN" } });
  const [sqH, sqM] = paper.intradaySquareOffIst.split(":").map(Number);
  const styleCache = new Map<string, string | null>();
  const styleOf = async (predictionId: string | null) => {
    if (!predictionId) return null;
    if (!styleCache.has(predictionId)) styleCache.set(predictionId, (await prisma.futuresPrediction.findUnique({ where: { id: predictionId }, select: { profile: true } }).catch(() => null))?.profile ?? null);
    return styleCache.get(predictionId) ?? null;
  };
  for (const { position: p, quote } of await markPositions(open, now)) {
    const d = p.direction as Direction;
    try {
      // Resting stop / target: levels crossed while the monitor was not watching (backend down, overnight) fill at the
      // level - or at the open when price gapped through - using the stored one-minute futures candles of the contract.
      if (paper.restingStopOrders) {
        const since = Math.max(p.updatedAt.getTime(), p.openedAt.getTime());
        if (now - since > 90_000) {
          const [row] = await repo.findIdsByKeys([p.instrumentKey]);
          const bars = row ? (await prisma.candle.findMany({ where: { instrumentId: row.id, interval: "1minute", timestamp: { gte: new Date(Math.floor(since / 60_000) * 60_000), lte: new Date(now - 60_000) } },
            orderBy: { timestamp: "asc" }, select: { timestamp: true, open: true, high: true, low: true } })).map((b) => ({ time: b.timestamp.getTime(), open: Number(b.open), high: Number(b.high), low: Number(b.low) })) : [];
          const missed = restingExit(d, n(p.stopLoss), p.target === null ? null : n(p.target), bars);
          if (missed) {
            const at = new Date(missed.time + 19_800_000).toISOString().slice(0, 16).replace("T", " ");
            if (await tx((t) => closeInTx(t, p.id, missed.price, `${missed.reason} (resting order${missed.gapped ? ", gapped through" : ""} at ${at} IST)`, charges))) out.closed++;
            continue;
          }
        }
      }
      if (!quote) continue;
      if (isIndianMarketOpen(new Date(now))) {
        await prisma.futuresPaperPosition.update({ where: { id: p.id }, data: { highestPrice: Math.max(n(p.highestPrice), quote.ltp), lowestPrice: Math.min(n(p.lowestPrice), quote.ltp) } });
        const hit = protectiveExit(d, n(p.stopLoss), p.target === null ? null : n(p.target), { bid: quote.bid, ask: quote.ask });
        if (hit) {
          const price = exitPriceFor(d, p.quantity, p.lotSize, quote) ?? hit.price;
          if (await tx((t) => closeInTx(t, p.id, price, hit.reason, charges))) out.closed++;
          continue;
        }
        const sq = intradaySquareOffDue({ style: await styleOf(p.predictionId), unlinkedAsIntraday: paper.squareOffUnlinkedPositions, openedIstDate: istDateKey(p.openedAt),
          todayIstDate: today, nowIstMinutes: istMinutes(now), squareOffMinutes: sqH * 60 + sqM });
        if (sq.due) {
          const price = exitPriceFor(d, p.quantity, p.lotSize, quote) ?? quote.ltp;
          if (await tx((t) => closeInTx(t, p.id, price, sq.reason!, charges))) out.closed++;
          continue;
        }
        if (p.expiry === today && istMinutes(now) >= hh * 60 + mm) {
          const price = exitPriceFor(d, p.quantity, p.lotSize, quote);
          if (price !== null && (await tx((t) => closeInTx(t, p.id, price, "EXPIRY", charges)))) out.closed++;
        }
      }
    } catch (error) {
      logger.warn({ error, positionId: p.id }, "Futures paper monitor: position check failed");
    }
  }

  if (isIndianMarketOpen(new Date(now))) {
    const pending = await prisma.futuresPaperOrder.findMany({ where: { status: "PENDING" } });
    for (const o of pending) {
      try {
        const quote = await getQuoteByKey(o.instrumentKey, now);
        if (!quote) continue;
        const fill = fillFromDepth(o.side as Side, o.quantity, quote.lotSize, book(quote), n(o.limitPrice));
        if (fill.filledQty === 0 || fill.avgPrice === null) continue;
        const e = await evaluateEntry(prisma, o.userId, { clientOrderId: o.clientOrderId, instrumentKey: o.instrumentKey, side: o.side as Side, lots: o.lots, orderType: "LIMIT", limitPrice: n(o.limitPrice), stopLoss: n(o.stopLoss), target: o.target === null ? null : n(o.target) }, now);
        const failed = e.checks.filter((c) => !c.passed);
        await tx(async (t) => {
          const claimed = await t.futuresPaperOrder.updateMany({ where: { id: o.id, status: "PENDING" }, data: { status: "PROCESSING" } });
          if (claimed.count === 0) return;
          if (failed.length > 0) {
            await t.futuresPaperOrder.update({ where: { id: o.id }, data: { status: "REJECTED", rejectReason: `At fill time: ${failed.map((c) => `${c.check}: ${c.detail}`).join("; ")}` } });
            return;
          }
          const fees = roundMoney(orderCharges(o.side as Side, fill.avgPrice! * fill.filledQty, charges).total);
          const position = await openFromFill(t, o.accountId, o.userId, quote, o.side as Side, fill.filledQty, fill.avgPrice!, n(o.stopLoss), o.target === null ? null : n(o.target), o.predictionId, fees, paper);
          await t.futuresPaperOrder.update({ where: { id: o.id }, data: { status: fill.unfilledQty > 0 ? "PARTIALLY_FILLED" : "FILLED", filledQty: fill.filledQty, avgFillPrice: fill.avgPrice!, charges: fees, positionId: position.id } });
          out.filled++;
        });
      } catch (error) {
        logger.warn({ error, orderId: o.id }, "Futures paper monitor: limit order check failed");
      }
    }
  }

  // Daily MTM settlement once per day after the close, at each contract's last price.
  if (!isIndianMarketOpen(new Date(now)) && istMinutes(now) >= 15 * 60 + 31) {
    const accounts = await prisma.futuresPaperAccount.findMany({ where: { OR: [{ lastSettledDate: null }, { lastSettledDate: { lt: today } }] } });
    for (const account of accounts) {
      try {
        const positions = await prisma.futuresPaperPosition.findMany({ where: { accountId: account.id, status: "OPEN" } });
        const marked = await markPositions(positions, now);
        await tx(async (t) => {
          const claimed = await t.futuresPaperAccount.updateMany({ where: { id: account.id, OR: [{ lastSettledDate: null }, { lastSettledDate: { lt: today } }] }, data: { lastSettledDate: today } });
          if (claimed.count === 0) return;
          for (const { position: p, quote } of marked) {
            if (!quote) continue; // no settlement price: carried, settled at the next one
            const pnl = roundMoney(openPnl(p.direction as Direction, quote.ltp, n(p.settlementRef), p.quantity));
            await t.futuresPaperPosition.update({ where: { id: p.id }, data: { settlementRef: quote.ltp, settledPnl: { increment: pnl } } });
            await t.futuresPaperAccount.update({ where: { id: account.id }, data: { cash: { increment: pnl } } });
            await t.futuresPaperLedger.create({ data: { accountId: account.id, type: "SETTLEMENT", amount: pnl, positionId: p.id, note: `Daily MTM ${today} @ ${quote.ltp.toFixed(2)}` } });
            out.settled++;
          }
        });
      } catch (error) {
        logger.warn({ error, accountId: account.id }, "Futures paper daily settlement failed");
      }
    }
  }
  return out;
}

// --- history --------------------------------------------------------------------------------------------------------

export async function listOrders(userId: string, limit = 100) {
  return prisma.futuresPaperOrder.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: limit });
}

export async function history(userId: string, limit = 100) {
  const positions = await prisma.futuresPaperPosition.findMany({ where: { userId, status: "CLOSED" }, orderBy: { closedAt: "desc" }, take: limit });
  return positions.map((p) => {
    const r = Math.abs(n(p.avgEntryPrice) - n(p.stopLoss)) * p.quantity;
    const gross = n(p.realizedPnl);
    const net = roundMoney(gross - n(p.charges));
    const highest = n(p.highestPrice);
    const lowest = n(p.lowestPrice);
    const entry = n(p.avgEntryPrice);
    const d = sign(p.direction as Direction);
    return {
      id: p.id, underlying: p.underlying, tradingSymbol: p.tradingSymbol, direction: p.direction, lots: p.quantity / p.lotSize, quantity: p.quantity,
      entryPrice: entry, exitPrice: n(p.exitPrice), exitReason: p.exitReason, stopLoss: n(p.stopLoss), target: p.target === null ? null : n(p.target),
      grossPnl: gross, charges: n(p.charges), netPnl: net, rMultiple: r > 0 ? net / r : null,
      mfe: roundMoney((d === 1 ? highest - entry : entry - lowest) * p.quantity), mae: roundMoney((d === 1 ? entry - lowest : highest - entry) * p.quantity),
      openedAt: p.openedAt.toISOString(), closedAt: p.closedAt?.toISOString() ?? null, predictionId: p.predictionId,
    };
  });
}
