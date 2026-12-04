import { prisma } from "../../../config/database.js";
import { getActive } from "../../../services/engineConfig.service.js";
import { getPositions } from "../../../services/portfolio.service.js";
import { logger } from "../../../utils/logger.js";
import { roundTripCharges } from "../calculations/charges.js";
import { RADAR_CONFIG_KEY, type RadarConfig } from "../configurations/radar.config.js";
import * as repo from "../repositories/futuresInstrument.repository.js";
import { listContracts } from "../services/futuresContracts.service.js";
import { getQuoteByKey } from "../services/futuresMarketData.service.js";
import { radarSnapshot, tradingDaysToExpiry } from "../services/futuresRadar.service.js";
import type { Profile } from "../strategies/types.js";
import type { FuturesPrediction } from "../types/radar.types.js";
import { adviseExit, type ExitAdvice, type ExitPositionInput } from "./exitAdvisor.rules.js";

/**
 * Exit advice for a user's open futures positions - paper positions and real Upstox positions (read-only: nothing is
 * placed, modified or closed). Exits only reduce exposure; the advice never opens or adds to a position.
 */

export interface ManualPosition {
  instrumentKey: string;
  side: "LONG" | "SHORT";
  profile: Profile;
  entryPrice: number;
  lots: number;
  stopLoss?: number | null;
  target1?: number | null;
  entryTime?: string | null;
  bestPrice?: number | null;
}

const NOTE = "Exit rules measured in research (Intraday ATR trail, Swing time exit, Positional T1) and in forward test - not independently validated. Warnings are information only.";

async function context(now: number) {
  const [radar, contracts] = await Promise.all([getActive<RadarConfig>(RADAR_CONFIG_KEY), listContracts(now)]);
  const predictions = new Map<string, FuturesPrediction>(radarSnapshot().predictions.map((p) => [`${p.instrument}:${p.profile}`, p]));
  return { charges: radar.payload.charges, contracts: new Map(contracts.map((c) => [c.instrumentKey, c])), predictions };
}
type Ctx = Awaited<ReturnType<typeof context>>;

/** Futures price and OI change over the last 15 closed minutes, from stored 1-minute candles (null when not available). */
async function oiWindow(instrumentKey: string, now: number): Promise<{ priceChangePct: number; oiChangePct: number } | null> {
  try {
    const [row] = await repo.findIdsByKeys([instrumentKey]);
    if (!row) return null;
    const rows = await prisma.candle.findMany({ where: { instrumentId: row.id, interval: "1minute", timestamp: { gte: new Date(now - 20 * 60_000), lte: new Date(now - 60_000) } },
      orderBy: { timestamp: "asc" }, select: { close: true, openInterest: true } });
    const pts = rows.filter((r) => r.openInterest !== null && Number(r.openInterest) > 0);
    if (pts.length < 10) return null;
    const a = pts[Math.max(0, pts.length - 16)], b = pts[pts.length - 1];
    return { priceChangePct: (Number(b.close) / Number(a.close) - 1) * 100, oiChangePct: (Number(b.openInterest) / Number(a.openInterest) - 1) * 100 };
  } catch {
    return null;
  }
}

async function advise(ctx: Ctx, base: Omit<ExitPositionInput, "ltp" | "quoteFresh" | "atr" | "tradingDaysToExpiry" | "radar" | "oiWindow" | "chargesAt">, instrumentKey: string, now: number): Promise<ExitAdvice> {
  const contract = ctx.contracts.get(instrumentKey);
  const quote = await getQuoteByKey(instrumentKey, now).catch(() => null);
  const pred = ctx.predictions.get(`${base.instrument}:${base.profile}`);
  const direction = base.side === "LONG" ? "LONG" : "SHORT";
  return adviseExit({
    ...base,
    contract: base.contract ?? contract?.tradingSymbol ?? null,
    ltp: quote && quote.ltp > 0 ? quote.ltp : null,
    quoteFresh: !!quote?.fresh,
    atr: pred?.referenceLevels?.atr ?? null,
    tradingDaysToExpiry: contract ? tradingDaysToExpiry(contract.expiry, now) : null,
    radar: pred ? { status: pred.classification.status, direction: pred.classification.direction } : null,
    oiWindow: await oiWindow(instrumentKey, now),
    chargesAt: (exit) => roundTripCharges(direction, base.entryPrice, exit, base.quantity, ctx.charges),
  }, now);
}

const istDay = (t: number) => Math.floor((t + 19_800_000) / 86_400_000);

export async function exitAdviceForUser(userId: string, now = Date.now()) {
  const ctx = await context(now);
  const positions: ExitAdvice[] = [];
  const notes: string[] = [];

  // paper positions
  const paper = await prisma.futuresPaperPosition.findMany({ where: { userId, status: "OPEN" } });
  for (const p of paper) {
    let profile: Profile | null = null;
    if (p.predictionId) profile = ((await prisma.futuresPrediction.findUnique({ where: { id: p.predictionId }, select: { profile: true } }).catch(() => null))?.profile ?? null) as Profile | null;
    const assumed = !profile;
    profile ??= istDay(p.openedAt.getTime()) === istDay(now) ? "INTRADAY" : "SWING";
    const long = p.direction === "LONG" || p.direction === "BUY";
    const a = await advise(ctx, {
      instrument: p.underlying, contract: p.tradingSymbol, source: "PAPER", side: long ? "LONG" : "SHORT", profile, entryPrice: Number(p.avgEntryPrice), quantity: p.quantity,
      originalStop: Number(p.stopLoss), currentStop: Number(p.stopLoss), target1: null, entryTime: p.openedAt.getTime(), bestPrice: long ? Number(p.highestPrice) : Number(p.lowestPrice),
    }, p.instrumentKey, now);
    if (assumed) a.reasons.unshift({ code: "STYLE_ASSUMED", kind: "INFO", message: `Trading style not recorded - assumed ${profile}.` });
    positions.push(a);
  }

  // real Upstox positions (read-only)
  try {
    const broker = await getPositions(userId);
    for (const b of broker.filter((x) => x.quantity !== 0 && ctx.contracts.has(x.instrumentKey))) {
      const c = ctx.contracts.get(b.instrumentKey)!;
      const profile: Profile = b.product === "I" ? "INTRADAY" : "SWING";
      const a = await advise(ctx, {
        instrument: c.underlying, contract: c.tradingSymbol, source: "BROKER", side: b.side, profile, entryPrice: b.avgPrice, quantity: Math.abs(b.quantity),
        originalStop: null, currentStop: null, target1: null, entryTime: null, bestPrice: null,
      }, b.instrumentKey, now);
      a.reasons.unshift({ code: "BROKER_POSITION", kind: "INFO", message: `Upstox position (${b.product === "I" ? "intraday product -> Intraday" : "carry product -> assumed Swing"}). The broker does not report your stop, entry time or peak price - use the manual check to give them.` });
      positions.push(a);
    }
  } catch (error) {
    logger.info({ error, userId }, "Futures exit advice: broker positions unavailable");
    notes.push("Upstox positions unavailable (not connected or the token expired) - only paper positions are shown.");
  }

  const order = { "EXIT NOW": 0, "MOVE STOP": 1, "DATA UNAVAILABLE": 2, HOLD: 3 } as const;
  positions.sort((a, b) => order[a.action] - order[b.action]);
  return { generatedAt: new Date(now).toISOString(), liveRecommendations: "DISABLED" as const, note: NOTE, notes, positions };
}

export async function exitAdviceForManual(input: ManualPosition, now = Date.now()) {
  const ctx = await context(now);
  const c = ctx.contracts.get(input.instrumentKey);
  if (!c) return { generatedAt: new Date(now).toISOString(), note: NOTE, advice: null, error: "Not a listed futures contract" };
  const advice = await advise(ctx, {
    instrument: c.underlying, contract: c.tradingSymbol, source: "MANUAL", side: input.side, profile: input.profile, entryPrice: input.entryPrice, quantity: input.lots * c.lotSize,
    originalStop: input.stopLoss ?? null, currentStop: input.stopLoss ?? null, target1: input.target1 ?? null,
    entryTime: input.entryTime ? Date.parse(input.entryTime) : null, bestPrice: input.bestPrice ?? null,
  }, input.instrumentKey, now);
  return { generatedAt: new Date(now).toISOString(), note: NOTE, advice };
}
