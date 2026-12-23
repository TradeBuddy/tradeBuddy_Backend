import type { Prisma } from "@prisma/client";
import { prisma } from "../../../config/database.js";
import { logger } from "../../../utils/logger.js";
import { isIndianMarketOpen, isNseHoliday } from "../../../utils/marketHours.js";
import { isEnabled } from "../../../services/featureFlags.service.js";
import { getActive } from "../../../services/engineConfig.service.js";
import * as connectionRepository from "../../../repositories/connection.repository.js";
import { syncHistoricalCandles } from "../../../services/candleSync.service.js";
import * as repo from "../repositories/futuresInstrument.repository.js";
import { toBars, TIMEFRAME_MS } from "../calculations/candles.js";
import { roundTripCharges } from "../calculations/charges.js";
import { evaluateSignal, SIGNAL_ENGINE_VERSION, type Evaluation, type ExitPolicy, type ReasonCode, type SignalParams } from "../calculations/signalEvaluation.js";
import { RADAR_CONFIG_KEY, type RadarConfig } from "../configurations/radar.config.js";
import { INTRADAY_EXIT_IST, MIN_INTRADAY_HOLD_MINUTES, SIGNALS_CONFIG_KEY, signalsConfig, type SignalsConfig } from "../configurations/signals.config.js";
import { PROFILE_TIMEFRAMES, type Profile } from "../strategies/types.js";
import type { FuturesPrediction } from "../types/radar.types.js";
import { FuturesSignal } from "../types/futures.types.js";
import { expiryInstant } from "./futuresContracts.service.js";

/**
 * Futures signal lifecycle (issue → pending entry → active → closed → evaluated) and its analytics.
 * - Issuance is session-aware and de-duplicated: one ACTIVE setup per underlying + profile + strategy + side (a
 *   database primary key makes a concurrent duplicate impossible), and a closed setup with the same levels isn't
 *   re-issued inside its cooldown. Issued rows are immutable; their entry rule, exit policy, execution model and
 *   cost version are stored with them so later config changes never rewrite history.
 * - Evaluation (engine v2) runs on the FUTURES CONTRACT's own candles (fetched once from the broker, reused from the
 *   database), records every target, MFE / MAE, gross / net P&L and R, and retries recoverable failures with reasons.
 *   Everything here is a hypothetical evaluation of the published signal - not paper or real trades.
 */

const MINUTE = 60_000;
const IST = 19_800_000;
const stats = { duplicatesPrevented: 0, sessionSkipped: 0, cooldownSkipped: 0, lastRunAt: null as number | null, lastRunError: null as string | null, failures: 0 };
const lastSync = new Map<string, number>();

async function signalsCfg(): Promise<SignalsConfig> {
  void signalsConfig;
  return (await getActive<SignalsConfig>(SIGNALS_CONFIG_KEY)).payload;
}

export function resetSignalState(): void {
  Object.assign(stats, { duplicatesPrevented: 0, sessionSkipped: 0, cooldownSkipped: 0, lastRunAt: null, lastRunError: null, failures: 0 });
  lastSync.clear();
}

/**
 * When a signal's evaluation window ends: intraday = that session's square-off time (default 15:15 IST, leaving 15
 * minutes before the 15:30 close to execute the exit - V2.3); swing 14 days; positional 42 days. Capped at expiry.
 */
export function signalDeadline(profile: Profile, issuedAt: number, expiryAt: number | null, intradayExitIst: string = INTRADAY_EXIT_IST): number {
  const [h, m] = intradayExitIst.split(":").map(Number);
  const raw = profile === "INTRADAY" ? Math.floor((issuedAt + IST) / 86_400_000) * 86_400_000 - IST + (h * 60 + m) * MINUTE : issuedAt + (profile === "SWING" ? 14 : 42) * 86_400_000;
  return expiryAt !== null ? Math.min(raw, expiryAt) : raw;
}

/** Spec §10: may a NEW actionable signal be issued now for this profile? */
export function sessionAllows(profile: Profile, now: number, cfg: SignalsConfig): { ok: boolean; reason: string | null } {
  if (!cfg.issueOnlyInSession) return { ok: true, reason: null };
  const at = new Date(now);
  if (isNseHoliday(at) || !isIndianMarketOpen(at)) return { ok: false, reason: "MARKET_SESSION_CLOSED" };
  if (profile === "INTRADAY") {
    const [h, m] = cfg.intradayIssueCutoff.split(":").map(Number);
    const minutes = Math.floor(((now + IST) % 86_400_000) / MINUTE);
    const [eh, em] = (cfg.intradayExitIst ?? INTRADAY_EXIT_IST).split(":").map(Number);
    // Never issue a signal with less than MIN_INTRADAY_HOLD_MINUTES before its own square-off, whatever the cutoff says.
    if (minutes >= Math.min(h * 60 + m, eh * 60 + em - MIN_INTRADAY_HOLD_MINUTES)) return { ok: false, reason: "INTRADAY_CUTOFF" };
  }
  return { ok: true, reason: null };
}

/** The active-setup identity: one live setup per instrument + contract + profile + strategy (+ version) + side. */
export function activeKey(p: Pick<FuturesPrediction, "instrument" | "instrumentKey" | "profile" | "strategyId" | "strategyVersion" | "signal">): string {
  return [p.instrument, p.instrumentKey, p.profile, p.strategyId, `v${p.strategyVersion ?? 1}`, p.signal].join("|");
}
/** The exact setup (levels included) - for the post-close cooldown. */
export function setupKey(p: FuturesPrediction): string {
  return [activeKey(p), `${p.entryRange.minimum?.toFixed(2)}-${p.entryRange.maximum?.toFixed(2)}`, p.stopLoss?.toFixed(2)].join("|");
}

/**
 * Called by the radar after each cycle. Returns how many new signals were issued. Never throws.
 */
export async function issueSignals(predictions: FuturesPrediction[], now = Date.now()): Promise<number> {
  if (!(await isEnabled("FUTURES_PREDICTION_ENABLED"))) return 0;
  const cfg = await signalsCfg();
  const radar = await getActive<RadarConfig>(RADAR_CONFIG_KEY);
  let created = 0;
  for (const raw of predictions) {
    const pick = issuable(raw, cfg.trackResearch);
    if (!pick) continue;
    const { p, track } = pick;
    const profile = p.profile;
    const session = sessionAllows(profile, now, cfg);
    if (!session.ok) { stats.sessionSkipped++; continue; }
    // Research setups get their own keys: they never block (or count as) a published signal for the same setup.
    const prefix = track === "RESEARCH" ? "RESEARCH|" : "";
    const key = prefix + setupKey(p);
    const lock = prefix + activeKey(p);
    try {
      // Cooldown: the same levels were already published and closed recently.
      const recent = await prisma.futuresPrediction.findFirst({ where: { setupKey: key }, orderBy: { predictedAt: "desc" }, select: { predictedAt: true, evaluation: { select: { exitAt: true, isFinal: true } } } });
      if (recent) {
        const since = (recent.evaluation?.exitAt ?? recent.predictedAt).getTime();
        if (now - since < cfg.cooldownMinutes[profile] * MINUTE) { stats.cooldownSkipped++; continue; }
      }
      const entryMs = TIMEFRAME_MS[PROFILE_TIMEFRAMES[profile].entry];
      const expiryAt = expiryInstant(p.expiry);
      const validUntil = now + cfg.entryValidityBars[profile] * entryMs;
      const deadline = signalDeadline(profile, now, expiryAt, cfg.intradayExitIst);
      await prisma.$transaction(async (tx) => {
        const row = await tx.futuresPrediction.create({
          data: {
            underlying: p.instrument, profile, signal: p.signal, strategyId: p.strategyId!, strategyVersion: p.strategyVersion ?? 1, modelVersion: p.modelVersion,
            instrumentKey: p.instrumentKey, tradingSymbol: p.contract, expiry: p.expiry, predictedAt: new Date(now), horizonEndsAt: new Date(deadline),
            referencePrice: p.referencePrice!, basisOffset: p.referencePrice! - p.spotPrice!, entryMin: p.entryRange.minimum!, entryMax: p.entryRange.maximum!,
            stopLoss: p.stopLoss!, target1: p.targets[0].level, target2: p.targets[1].level, target3: p.targets[2].level,
            buyScore: p.technicalScore.buy, sellScore: p.technicalScore.sell, lotSize: p.lotSize, payload: JSON.parse(JSON.stringify(p)),
            setupKey: key, entryType: "LIMIT_ZONE", entryRule: { type: "LIMIT_ZONE", min: p.entryRange.minimum, max: p.entryRange.maximum, validUntil: new Date(validUntil).toISOString(), validityBars: cfg.entryValidityBars[profile] },
            validUntil: new Date(validUntil), exitPolicy: cfg.exitPolicy as Prisma.InputJsonValue, executionModel: cfg.execution as Prisma.InputJsonValue,
            costVersion: `radar-config-v${radar.version ?? "default"}`, spotAtIssue: p.spotPrice!, confidence: p.classification?.setupScore ?? null,
            marketRegime: p.marketRegime.directional, contractMonth: "CURRENT", lots: cfg.defaultLots, track,
          },
        });
        await tx.futuresActiveSetup.create({ data: { setupKey: lock, predictionId: row.id, underlying: p.instrument, profile } });
        await tx.futuresSignalEvaluation.create({ data: { predictionId: row.id, lifecycleStatus: "PENDING_ENTRY", entryStatus: "PENDING", finalOutcome: "PENDING_ENTRY", lots: cfg.defaultLots, lotSize: p.lotSize, engineVersion: SIGNAL_ENGINE_VERSION, exitPolicyVersion: cfg.exitPolicy.version, executionModelVersion: cfg.execution.version, costVersion: `radar-config-v${radar.version ?? "default"}`, nextRetryAt: new Date(now) } });
        await tx.futuresSignalEvent.create({ data: { predictionId: row.id, type: "ISSUED", at: new Date(now), price: p.referencePrice!, detail: { entry: [p.entryRange.minimum, p.entryRange.maximum], stop: p.stopLoss, targets: p.targets.map((t) => t.level) } } });
      });
      created++;
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") { stats.duplicatesPrevented++; continue; } // an active setup already exists
      logger.warn({ error, underlying: p.instrument, profile }, "Futures signal not issued");
    }
  }
  return created;
}

/**
 * What gets tracked from a radar prediction: a READY signal as a SIGNAL; a RESEARCH setup (WATCH only because its
 * strategy isn't validated yet - every live check passed) as a RESEARCH forward paper trade on its leaning side.
 * Anything without complete levels is skipped.
 */
export function issuable(p: FuturesPrediction, trackResearch: boolean): { p: FuturesPrediction; track: "SIGNAL" | "RESEARCH" } | null {
  const complete = (x: FuturesPrediction) => x.stopLoss !== null && x.targets.length >= 3 && x.referencePrice !== null && x.spotPrice !== null && x.entryRange.minimum !== null && x.entryRange.maximum !== null;
  if (p.signal !== FuturesSignal.NO_TRADE && p.strategyId) return complete(p) ? { p, track: "SIGNAL" } : null;
  const c = p.classification;
  if (!trackResearch || !c || c.status !== "WATCH" || !c.research || (c.direction !== "BUY" && c.direction !== "SELL") || !c.candidateStrategyId) return null;
  const research = { ...p, signal: c.direction as unknown as FuturesPrediction["signal"], strategyId: c.candidateStrategyId };
  return complete(research) ? { p: research, track: "RESEARCH" } : null;
}

// --- evaluation job -------------------------------------------------------------------------------------------------

type PredictionRow = Prisma.FuturesPredictionGetPayload<{ include: { evaluation: true } }>;

/** The parameters a signal was issued with (older rows: derived from what they stored, with config defaults marked). */
export function paramsOf(row: PredictionRow, cfg: SignalsConfig): SignalParams {
  const payload = row.payload as { validUntil?: string } | null;
  const entryMs = TIMEFRAME_MS[PROFILE_TIMEFRAMES[row.profile as Profile].entry];
  const issuedAt = row.predictedAt.getTime();
  const expiryAt = expiryInstant(row.expiry);
  const validUntil = row.validUntil?.getTime() ?? (payload?.validUntil ? Math.max(Date.parse(payload.validUntil), issuedAt + entryMs) : issuedAt + entryMs);
  return {
    side: row.signal as "BUY" | "SELL", entryMin: Number(row.entryMin), entryMax: Number(row.entryMax), stop: Number(row.stopLoss),
    targets: [Number(row.target1), Number(row.target2), Number(row.target3)], issuedAt, validUntil,
    // Stored deadline wins (history is never rewritten); legacy rows without one keep the 15:30 rule they were issued under.
    deadline: row.validUntil ? row.horizonEndsAt.getTime() : signalDeadline(row.profile as Profile, issuedAt, expiryAt, "15:30"), expiryAt,
    lotSize: row.lotSize, lots: row.lots ?? cfg.defaultLots,
    exitPolicy: (row.exitPolicy as ExitPolicy | null) ?? { ...cfg.exitPolicy, version: `${cfg.exitPolicy.version}+legacy-default` } as ExitPolicy,
    execution: (row.executionModel as SignalParams["execution"] | null) ?? cfg.execution,
  };
}

/** Net money for an evaluated signal: charges per exit leg (each leg's own quantity and prices), slippage already in the fills. */
export function moneyOf(ev: Evaluation, p: SignalParams, charges: RadarConfig["charges"]) {
  if (!ev.entry || !ev.risk || ev.grossPnl === null) return null;
  const direction = p.side === "BUY" ? "LONG" : "SHORT";
  const total = ev.exits.reduce((s, x) => s + roundTripCharges(direction, ev.entry!.price, x.price, p.lotSize * x.lots, charges), 0);
  const slip = p.execution.slippageBps / 10_000;
  const slippageCost = Math.abs(ev.entry.slippage) * p.lotSize * p.lots + ev.exits.reduce((s, x) => s + (x.price * slip) * p.lotSize * x.lots, 0);
  const net = ev.grossPnl - total;
  return { charges: Math.round(total * 100) / 100, slippageCost: Math.round(slippageCost * 100) / 100, netPnl: Math.round(net * 100) / 100, netR: Math.round((net / ev.risk.total) * 1000) / 1000 };
}

async function ensureCandles(instrumentKey: string, fromDate: Date, cfg: SignalsConfig, now: number): Promise<{ ok: true } | { ok: false; reason: ReasonCode; error: string }> {
  const last = lastSync.get(instrumentKey) ?? 0;
  if (now - last < cfg.evaluation.minSyncIntervalSeconds * 1000) return { ok: true };
  const connection = await connectionRepository.findAnyConnected().catch(() => null);
  if (!connection?.accessToken) return { ok: false, reason: "LIVE_FEED_UNAVAILABLE", error: "No connected broker account to fetch contract candles" };
  try {
    const result = await syncHistoricalCandles(instrumentKey, cfg.evaluation.timeframe, connection.accessToken, { fromDate });
    lastSync.set(instrumentKey, now);
    if (result.chunksFetched === 0 && result.chunksFailed > 0) return { ok: false, reason: "BROKER_API_ERROR", error: `${result.chunksFailed} candle requests failed` };
    return { ok: true };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: /not found/i.test(msg) ? "CONTRACT_DATA_UNAVAILABLE" : "BROKER_API_ERROR", error: msg };
  }
}

/** Evaluates one signal and stores the result idempotently. */
export async function evaluateOne(row: PredictionRow, now = Date.now(), opts: { sync?: boolean } = {}): Promise<string> {
  const cfg = await signalsCfg();
  const radar = (await getActive<RadarConfig>(RADAR_CONFIG_KEY)).payload;
  const params = paramsOf(row, cfg);
  const tf = cfg.evaluation.timeframe;
  const prev = row.evaluation;
  const fail = async (reason: ReasonCode, error: string, recoverable: boolean) => {
    const retryCount = (prev?.retryCount ?? 0) + 1;
    const windowOver = now >= params.deadline;
    const giveUp = !recoverable || (retryCount > cfg.evaluation.maxRetries && windowOver);
    const wait = cfg.evaluation.retryMinutes[Math.min(retryCount - 1, cfg.evaluation.retryMinutes.length - 1)];
    const data = {
      lifecycleStatus: giveUp ? "NO_DATA" : prev?.lifecycleStatus ?? "PENDING_ENTRY", entryStatus: prev?.entryStatus ?? "PENDING", finalOutcome: giveUp ? "NO_DATA" : prev?.finalOutcome ?? "PENDING_ENTRY",
      isFinal: giveUp, reasonCode: reason, retryCount, lastError: error, nextRetryAt: giveUp ? null : new Date(now + wait * MINUTE), evaluatedAt: new Date(now),
      lots: params.lots, lotSize: params.lotSize, engineVersion: SIGNAL_ENGINE_VERSION,
    };
    await prisma.futuresSignalEvaluation.upsert({ where: { predictionId: row.id }, create: { predictionId: row.id, ...data }, update: data });
    if (giveUp) await releaseSetup(row.id);
    stats.failures++;
    return giveUp ? "NO_DATA" : "RETRY";
  };

  const instrument = await prisma.instrument.findUnique({ where: { instrumentKey: row.instrumentKey }, select: { id: true } });
  if (!instrument) return fail("CONTRACT_DATA_UNAVAILABLE", `No instrument record for ${row.instrumentKey}`, now < params.deadline);
  if (opts.sync !== false) {
    const synced = await ensureCandles(row.instrumentKey, new Date(params.issuedAt - 86_400_000), cfg, now);
    if (!synced.ok) return fail(synced.reason, synced.error, synced.reason !== "CONTRACT_DATA_UNAVAILABLE");
  }
  const rows = await repo.findCandles(instrument.id, tf, new Date(params.issuedAt), new Date(Math.min(now, params.deadline)));
  const bars = toBars(rows, true);
  let ev: Evaluation;
  try {
    ev = evaluateSignal(params, bars, now);
  } catch (error) {
    return fail("EVALUATION_ERROR", error instanceof Error ? error.message : String(error), false);
  }
  // A running window whose newest candle is old while the market is open = stale data (not a result).
  const lastBar = bars[bars.length - 1]?.time ?? null;
  const stale = !ev.final && isIndianMarketOpen(new Date(now)) && (lastBar === null || now - lastBar > 30 * MINUTE) && now > params.issuedAt + 30 * MINUTE;
  const money = moneyOf(ev, params, radar.charges);
  const data = {
    lifecycleStatus: ev.lifecycle, entryStatus: ev.entryStatus, finalOutcome: ev.finalOutcome, isFinal: ev.final,
    reasonCode: ev.reasonCode ?? (stale ? "STALE_MARKET_DATA" : !ev.final && now < params.deadline ? null : null),
    entryAt: ev.entry ? new Date(ev.entry.at) : null, entryPrice: ev.entry?.price ?? null, entryRequested: ev.entry?.requested ?? null, entrySlippage: ev.entry?.slippage ?? null,
    t1Hit: ev.targets[0].hit, t1At: ev.targets[0].at ? new Date(ev.targets[0].at) : null, t2Hit: ev.targets[1].hit, t2At: ev.targets[1].at ? new Date(ev.targets[1].at) : null,
    t3Hit: ev.targets[2].hit, t3At: ev.targets[2].at ? new Date(ev.targets[2].at) : null, highestTarget: ev.highestTarget,
    exitAt: ev.exit ? new Date(ev.exit.at) : null, exitPrice: ev.exit?.price ?? null, exitReason: ev.exit?.reason ?? null, exits: ev.exits as unknown as Prisma.InputJsonValue,
    holdingMinutes: ev.holdingMinutes, currentStop: ev.currentStop, lots: params.lots, lotSize: params.lotSize,
    riskPerUnit: ev.risk?.perUnit ?? null, riskPerLot: ev.risk?.perLot ?? null, totalRisk: ev.risk?.total ?? null,
    rrT1: ev.rewardRisk[0], rrT2: ev.rewardRisk[1], rrT3: ev.rewardRisk[2],
    grossPnl: ev.grossPnl, charges: money?.charges ?? null, slippageCost: money?.slippageCost ?? null, netPnl: money?.netPnl ?? null, grossR: ev.grossR, netR: money?.netR ?? null,
    mfePoints: ev.excursion?.mfePoints ?? null, maePoints: ev.excursion?.maePoints ?? null, mfePct: ev.excursion?.mfePct ?? null, maePct: ev.excursion?.maePct ?? null,
    mfeR: ev.excursion?.mfeR ?? null, maeR: ev.excursion?.maeR ?? null, mfeAt: ev.excursion?.mfeAt ? new Date(ev.excursion.mfeAt) : null, maeAt: ev.excursion?.maeAt ? new Date(ev.excursion.maeAt) : null,
    maxUnrealisedProfit: ev.excursion?.maxUnrealisedProfit ?? null, maxUnrealisedLoss: ev.excursion?.maxUnrealisedLoss ?? null,
    dataSource: "FUTURES_CONTRACT_CANDLES", dataTimeframe: tf, barsUsed: ev.barsUsed, engineVersion: SIGNAL_ENGINE_VERSION,
    executionModelVersion: params.execution.version, exitPolicyVersion: params.exitPolicy.version,
    retryCount: 0, lastError: null, lastSuccessAt: new Date(now), nextRetryAt: ev.final ? null : new Date(now + 5 * MINUTE), evaluatedAt: new Date(now),
  };
  await prisma.futuresSignalEvaluation.upsert({ where: { predictionId: row.id }, create: { predictionId: row.id, ...data }, update: data });
  await prisma.futuresSignalEvent.createMany({ data: ev.events.map((e) => ({ predictionId: row.id, type: e.type, at: new Date(e.at), price: e.price, detail: (e.detail ?? undefined) as Prisma.InputJsonValue | undefined })), skipDuplicates: true });
  if (ev.final) await releaseSetup(row.id);
  return ev.finalOutcome;
}

async function releaseSetup(predictionId: string): Promise<void> {
  await prisma.futuresActiveSetup.deleteMany({ where: { predictionId } });
}

/** Background job: evaluates due signals (new, running or retrying), oldest first, a bounded number per run. */
export async function evaluateSignals(now = Date.now()): Promise<number> {
  if (!(await isEnabled("FUTURES_PREDICTION_ENABLED"))) return 0;
  const cfg = await signalsCfg();
  stats.lastRunAt = now;
  try {
    const due = await prisma.futuresPrediction.findMany({
      where: { OR: [{ evaluation: null }, { evaluation: { isFinal: false, OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: new Date(now) } }] } }] },
      orderBy: { predictedAt: "asc" }, take: cfg.evaluation.maxSignalsPerRun, include: { evaluation: true },
    });
    let n = 0;
    for (const row of due) {
      await evaluateOne(row, now).catch((error) => logger.warn({ error, id: row.id }, "Futures signal evaluation failed"));
      n++;
    }
    stats.lastRunError = null;
    return n;
  } catch (error) {
    stats.lastRunError = error instanceof Error ? error.message : String(error);
    throw error;
  }
}

/** Authorised re-evaluation: re-runs the engine on the stored parameters (idempotent - events are de-duplicated). */
export async function reevaluate(id: string, now = Date.now()) {
  const row = await prisma.futuresPrediction.findUnique({ where: { id }, include: { evaluation: true } });
  if (!row) return null;
  lastSync.delete(row.instrumentKey);
  const outcome = await evaluateOne(row, now);
  return { id, outcome };
}

// --- history, summary and analytics -------------------------------------------------------------------------------

export interface SignalFilters {
  from?: string; to?: string; q?: string; profile?: string; strategy?: string; strategyVersion?: number; direction?: string; regime?: string;
  entryStatus?: string; outcome?: string; lifecycle?: string; highestTarget?: number; minConfidence?: number; maxConfidence?: number;
  minNetR?: number; maxNetR?: number; dataQuality?: "OK" | "ISSUE"; contractMonth?: string;
  /** SIGNAL (published, the default) or RESEARCH (automatic forward paper trades). */
  track?: "SIGNAL" | "RESEARCH";
  /** Only signals whose result is final (past opportunities). */
  ended?: "true";
}

export function whereOf(f: SignalFilters): Prisma.FuturesPredictionWhereInput {
  const ev: Prisma.FuturesSignalEvaluationWhereInput = {
    ...(f.entryStatus ? { entryStatus: f.entryStatus } : {}),
    ...(f.outcome ? { finalOutcome: f.outcome } : {}),
    ...(f.ended ? { isFinal: true } : {}),
    ...(f.lifecycle ? { lifecycleStatus: f.lifecycle } : {}),
    ...(f.highestTarget !== undefined ? { highestTarget: f.highestTarget } : {}),
    ...(f.minNetR !== undefined || f.maxNetR !== undefined ? { netR: { ...(f.minNetR !== undefined ? { gte: f.minNetR } : {}), ...(f.maxNetR !== undefined ? { lte: f.maxNetR } : {}) } } : {}),
    ...(f.dataQuality === "ISSUE" ? { reasonCode: { not: null } } : f.dataQuality === "OK" ? { reasonCode: null } : {}),
  };
  return {
    track: f.track ?? "SIGNAL",
    ...(f.from || f.to ? { predictedAt: { ...(f.from ? { gte: new Date(`${f.from}T00:00:00+05:30`) } : {}), ...(f.to ? { lte: new Date(`${f.to}T23:59:59.999+05:30`) } : {}) } } : {}),
    ...(f.q ? { OR: [{ underlying: { contains: f.q.toUpperCase() } }, { tradingSymbol: { contains: f.q.toUpperCase() } }, { id: f.q }] } : {}),
    ...(f.profile ? { profile: f.profile } : {}),
    ...(f.strategy ? { strategyId: f.strategy } : {}),
    ...(f.strategyVersion !== undefined ? { strategyVersion: f.strategyVersion } : {}),
    ...(f.direction ? { signal: f.direction } : {}),
    ...(f.regime ? { marketRegime: f.regime } : {}),
    ...(f.contractMonth ? { contractMonth: f.contractMonth } : {}),
    ...(f.minConfidence !== undefined || f.maxConfidence !== undefined ? { confidence: { ...(f.minConfidence !== undefined ? { gte: f.minConfidence } : {}), ...(f.maxConfidence !== undefined ? { lte: f.maxConfidence } : {}) } } : {}),
    ...(Object.keys(ev).length ? { evaluation: ev } : {}),
  };
}

const num = (v: Prisma.Decimal | number | null | undefined) => (v === null || v === undefined ? null : Number(v));

export function flatten(row: PredictionRow) {
  const e = row.evaluation;
  const payload = row.payload as { technicalScore?: { buy: number; sell: number }; marketRegime?: { directional: string; volatility: string }; classification?: { setupScore?: number }; scores?: unknown; spotPrice?: number } | null;
  return {
    id: row.id, issuedAt: row.predictedAt.toISOString(), instrument: row.underlying, contract: row.tradingSymbol, instrumentKey: row.instrumentKey, expiry: row.expiry,
    contractMonth: row.contractMonth, profile: row.profile, direction: row.signal, strategyId: row.strategyId, strategyVersion: row.strategyVersion, modelVersion: row.modelVersion,
    entryMin: num(row.entryMin), entryMax: num(row.entryMax), suggestedEntry: (num(row.entryMin)! + num(row.entryMax)!) / 2, stopLoss: num(row.stopLoss),
    target1: num(row.target1), target2: num(row.target2), target3: num(row.target3),
    confidence: row.confidence ?? payload?.classification?.setupScore ?? (row.signal === "BUY" ? row.buyScore : row.sellScore),
    spotAtIssue: num(row.spotAtIssue) ?? payload?.spotPrice ?? null, futuresAtIssue: num(row.referencePrice), lotSize: row.lotSize, lots: e?.lots ?? row.lots ?? null,
    marketRegime: row.marketRegime ?? payload?.marketRegime?.directional ?? null, validUntil: row.validUntil?.toISOString() ?? null, deadline: row.horizonEndsAt.toISOString(),
    entryType: row.entryType ?? "LIMIT_ZONE (legacy)", exitPolicy: row.exitPolicy ?? null, legacy: row.setupKey === null,
    lifecycle: e?.lifecycleStatus ?? "ISSUED", entryStatus: e?.entryStatus ?? "PENDING", outcome: e?.finalOutcome ?? "PENDING_ENTRY", isFinal: e?.isFinal ?? false, reasonCode: e?.reasonCode ?? null,
    entryAt: e?.entryAt?.toISOString() ?? null, entryPrice: num(e?.entryPrice), entrySlippage: num(e?.entrySlippage),
    t1Hit: e?.t1Hit ?? false, t1At: e?.t1At?.toISOString() ?? null, t2Hit: e?.t2Hit ?? false, t2At: e?.t2At?.toISOString() ?? null, t3Hit: e?.t3Hit ?? false, t3At: e?.t3At?.toISOString() ?? null,
    highestTarget: e?.highestTarget ?? 0, exitAt: e?.exitAt?.toISOString() ?? null, exitPrice: num(e?.exitPrice), exitReason: e?.exitReason ?? null, holdingMinutes: e?.holdingMinutes ?? null,
    riskPerUnit: num(e?.riskPerUnit), riskPerLot: num(e?.riskPerLot), totalRisk: num(e?.totalRisk), rrT1: e?.rrT1 ?? null, rrT2: e?.rrT2 ?? null, rrT3: e?.rrT3 ?? null,
    grossPnl: num(e?.grossPnl), charges: num(e?.charges), slippageCost: num(e?.slippageCost), netPnl: num(e?.netPnl), grossR: e?.grossR ?? null, netR: e?.netR ?? null,
    mfePoints: num(e?.mfePoints), maePoints: num(e?.maePoints), mfePct: e?.mfePct ?? null, maePct: e?.maePct ?? null, mfeR: e?.mfeR ?? null, maeR: e?.maeR ?? null,
    mfeAt: e?.mfeAt?.toISOString() ?? null, maeAt: e?.maeAt?.toISOString() ?? null, maxUnrealisedProfit: num(e?.maxUnrealisedProfit), maxUnrealisedLoss: num(e?.maxUnrealisedLoss),
    dataSource: e?.dataSource ?? null, dataTimeframe: e?.dataTimeframe ?? null, barsUsed: e?.barsUsed ?? 0, engineVersion: e?.engineVersion ?? null,
    retryCount: e?.retryCount ?? 0, lastError: e?.lastError ?? null, lastEvaluatedAt: e?.evaluatedAt?.toISOString() ?? null, lastSuccessAt: e?.lastSuccessAt?.toISOString() ?? null,
    evaluationDelayMinutes: e?.exitAt && e?.lastSuccessAt ? Math.round((e.lastSuccessAt.getTime() - e.exitAt.getTime()) / MINUTE) : null,
  };
}
export type SignalRow = ReturnType<typeof flatten>;

/** Spec §15 metrics. Valid evaluated = trades that triggered and closed with a priced exit (not ambiguous / no data). */
export function summarizeSignals(rows: SignalRow[], thresholds: [number, number, number], now = Date.now()) {
  const valid = rows.filter((r) => r.isFinal && r.lifecycle === "EVALUATED" && r.netPnl !== null);
  const triggered = rows.filter((r) => r.entryStatus === "TRIGGERED");
  const due = rows.filter((r) => Date.parse(r.deadline) <= now || r.isFinal);
  const ok = due.filter((r) => r.isFinal && r.lifecycle !== "NO_DATA");
  const pos = valid.filter((r) => r.netPnl! > 0);
  const neg = valid.filter((r) => r.netPnl! < 0);
  const sumPos = pos.reduce((s, r) => s + r.netPnl!, 0);
  const sumNeg = Math.abs(neg.reduce((s, r) => s + r.netPnl!, 0));
  const ratio = (a: number, b: number) => (b > 0 ? Math.round((1000 * a) / b) / 10 : null);
  const n = valid.length;
  const label = n < thresholds[0] ? "Insufficient sample" : n < thresholds[1] ? "Preliminary results" : n < thresholds[2] ? "Developing evidence" : "Larger sample available";
  // Max drawdown of the cumulative net-R series (independent signals in issue order - not a portfolio equity curve).
  let cum = 0, peak = 0, dd = 0, streak = 0, maxStreak = 0;
  for (const r of [...valid].sort((a, b) => a.issuedAt.localeCompare(b.issuedAt))) {
    cum += r.netR ?? 0; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum);
    streak = (r.netPnl ?? 0) < 0 ? streak + 1 : 0; maxStreak = Math.max(maxStreak, streak);
  }
  const avg = (xs: number[]) => (xs.length ? Math.round((1000 * xs.reduce((s, x) => s + x, 0)) / xs.length) / 1000 : null);
  return {
    issued: rows.length, triggered: triggered.length, pendingEntry: rows.filter((r) => r.lifecycle === "PENDING_ENTRY" || r.lifecycle === "ISSUED").length,
    active: rows.filter((r) => r.lifecycle === "ACTIVE").length, evaluated: valid.length, untriggered: rows.filter((r) => r.lifecycle === "EXPIRED_UNTRIGGERED").length,
    invalidated: rows.filter((r) => r.lifecycle === "INVALIDATED").length, ambiguous: rows.filter((r) => r.lifecycle === "AMBIGUOUS").length, noData: rows.filter((r) => r.lifecycle === "NO_DATA").length,
    wins: pos.length, losses: neg.length, breakeven: n - pos.length - neg.length,
    winRate: ratio(pos.length, n), entryTriggerRate: ratio(triggered.length, rows.length),
    t1HitRate: ratio(valid.filter((r) => r.t1Hit).length, n), t2HitRate: ratio(valid.filter((r) => r.t2Hit).length, n), t3HitRate: ratio(valid.filter((r) => r.t3Hit).length, n),
    stopRate: ratio(valid.filter((r) => r.outcome === "STOP_LOSS_HIT" || r.outcome === "TRAILING_STOP_HIT").length, n),
    profitFactor: sumNeg > 0 ? Math.round((100 * sumPos) / sumNeg) / 100 : null,
    expectancy: n ? Math.round(valid.reduce((s, r) => s + r.netPnl!, 0) / n) : null, avgGrossR: avg(valid.map((r) => r.grossR ?? 0)), avgNetR: avg(valid.map((r) => r.netR ?? 0)),
    totalNetR: Math.round(valid.reduce((s, r) => s + (r.netR ?? 0), 0) * 1000) / 1000,
    grossPnl: Math.round(valid.reduce((s, r) => s + (r.grossPnl ?? 0), 0)), charges: Math.round(valid.reduce((s, r) => s + (r.charges ?? 0), 0)), netPnl: Math.round(valid.reduce((s, r) => s + r.netPnl!, 0)),
    avgProfit: pos.length ? Math.round(sumPos / pos.length) : null, avgLoss: neg.length ? -Math.round(sumNeg / neg.length) : null,
    avgHoldingMinutes: avg(valid.map((r) => r.holdingMinutes ?? 0)), maxDrawdownR: Math.round(dd * 1000) / 1000, maxConsecutiveLosses: maxStreak,
    dataCoverage: ratio(ok.length, due.length), dueForEvaluation: due.length,
    sampleSize: n, sampleLabel: label,
  };
}

const PAGE_MAX = 200;
const SORTS: Record<string, Prisma.FuturesPredictionOrderByWithRelationInput> = {
  issuedAt: { predictedAt: "desc" }, "-issuedAt": { predictedAt: "asc" }, instrument: { underlying: "asc" }, confidence: { confidence: "desc" },
  netR: { evaluation: { netR: "desc" } }, "-netR": { evaluation: { netR: "asc" } }, netPnl: { evaluation: { netPnl: "desc" } }, "-netPnl": { evaluation: { netPnl: "asc" } },
};

/** History: server-side filters + pagination; the summary is computed over the SAME filtered set (all pages). */
export async function listSignals(f: SignalFilters, page = 1, pageSize = 25, sort = "issuedAt", now = Date.now()) {
  const cfg = await signalsCfg();
  const where = whereOf(f);
  const size = Math.min(Math.max(1, pageSize), PAGE_MAX);
  const [total, rows, all] = await Promise.all([
    prisma.futuresPrediction.count({ where }),
    prisma.futuresPrediction.findMany({ where, orderBy: SORTS[sort] ?? SORTS.issuedAt, skip: (Math.max(1, page) - 1) * size, take: size, include: { evaluation: true } }),
    prisma.futuresPrediction.findMany({ where, include: { evaluation: true } }),
  ]);
  return { total, page: Math.max(1, page), pageSize: size, items: rows.map(flatten), summary: summarizeSignals(all.map(flatten), cfg.sampleThresholds, now), scope: { filters: f, note: "Summary covers every signal matching these filters (all pages)." } };
}

export async function filteredRows(f: SignalFilters): Promise<SignalRow[]> {
  return (await prisma.futuresPrediction.findMany({ where: whereOf(f), orderBy: { predictedAt: "desc" }, include: { evaluation: true } })).map(flatten);
}

/** One signal: parameters, evaluation, timeline, the explanation recorded at issue, and the contract's candles. */
export async function getSignal(id: string) {
  const row = await prisma.futuresPrediction.findUnique({ where: { id }, include: { evaluation: true, events: { orderBy: { at: "asc" } } } });
  if (!row) return null;
  const cfg = await signalsCfg();
  const params = paramsOf(row, cfg);
  const instrument = await prisma.instrument.findUnique({ where: { instrumentKey: row.instrumentKey }, select: { id: true } });
  const tf = row.evaluation?.dataTimeframe ?? cfg.evaluation.timeframe;
  const end = row.evaluation?.exitAt ? row.evaluation.exitAt.getTime() + 60 * MINUTE : Math.min(Date.now(), params.deadline);
  const candles = instrument ? toBars(await repo.findCandles(instrument.id, tf, new Date(params.issuedAt - 60 * MINUTE), new Date(end)), true).slice(-800) : [];
  const payload = row.payload as Record<string, unknown> & { strategies?: Array<{ id: string; side: string; conditions: unknown[] }>; scores?: Record<string, unknown>; riskChecks?: unknown[]; classification?: unknown; supportingFactors?: string[]; contradictoryFactors?: string[]; missingFactors?: string[] };
  const strategy = payload.strategies?.find((s) => s.id === row.strategyId && s.side === row.signal) ?? null;
  const side = row.signal === "BUY" ? "buy" : "sell";
  return {
    signal: flatten(row),
    params: { ...params, issuedAt: new Date(params.issuedAt).toISOString(), validUntil: new Date(params.validUntil).toISOString(), deadline: new Date(params.deadline).toISOString(), expiryAt: params.expiryAt ? new Date(params.expiryAt).toISOString() : null },
    events: row.events.map((e) => ({ type: e.type, at: e.at.toISOString(), price: num(e.price), detail: e.detail })),
    exits: row.evaluation?.exits ?? [],
    // Only what the strategy actually evaluated at issue - nothing generated after the fact.
    explanation: { conditions: strategy?.conditions ?? [], score: (payload.scores as Record<string, unknown> | undefined)?.[side] ?? null, riskChecks: payload.riskChecks ?? [], classification: payload.classification ?? null, supporting: payload.supportingFactors ?? [], contradictory: payload.contradictoryFactors ?? [], missing: payload.missingFactors ?? [] },
    candles: { timeframe: tf, source: "FUTURES_CONTRACT_CANDLES", bars: candles },
    labels: { hypothetical: "Hypothetical evaluation of the published signal (not a paper or real trade). Charges are estimates from the configured schedule." },
  };
}

// --- analytics tabs -----------------------------------------------------------------------------------------------

const groupBy = <T,>(xs: T[], key: (x: T) => string) => { const m = new Map<string, T[]>(); for (const x of xs) { const k = key(x); m.set(k, [...(m.get(k) ?? []), x]); } return m; };
const confBucket = (c: number | null) => (c === null ? "n/a" : c < 50 ? "Below 50" : c < 60 ? "50-59" : c < 70 ? "60-69" : c < 80 ? "70-79" : c < 90 ? "80-89" : "90-100");
const istHour = (iso: string) => new Date(Date.parse(iso) + IST).toISOString().slice(11, 13);
const weekday = (iso: string) => ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(Date.parse(iso) + IST).getUTCDay()];
const daysToExpiry = (r: SignalRow) => Math.floor((Date.parse(`${r.expiry}T15:30:00+05:30`) - Date.parse(r.issuedAt)) / 86_400_000);
const expiryBucket = (d: number) => (d <= 2 ? "0-2 days" : d <= 7 ? "3-7 days" : d <= 15 ? "8-15 days" : "16+ days");

export async function analytics(f: SignalFilters, now = Date.now()) {
  const cfg = await signalsCfg();
  const rows = await filteredRows(f);
  const sum = (xs: SignalRow[]) => summarizeSignals(xs, cfg.sampleThresholds, now);
  const table = (key: (r: SignalRow) => string) => [...groupBy(rows, key)].map(([k, xs]) => ({ key: k, ...sum(xs) })).sort((a, b) => b.issued - a.issued);
  const valid = rows.filter((r) => r.isFinal && r.lifecycle === "EVALUATED" && r.netPnl !== null).sort((a, b) => a.issuedAt.localeCompare(b.issuedAt));
  let cum = 0, peak = 0;
  const curve = valid.map((r) => { cum += r.netR ?? 0; peak = Math.max(peak, cum); return { at: r.exitAt ?? r.issuedAt, cumulativeNetR: Math.round(cum * 1000) / 1000, drawdownR: Math.round((peak - cum) * 1000) / 1000 }; });
  const byPeriod = (len: number) => [...groupBy(valid, (r) => (r.exitAt ?? r.issuedAt).slice(0, len))].map(([k, xs]) => ({ period: k, trades: xs.length, netPnl: Math.round(xs.reduce((s, r) => s + r.netPnl!, 0)), netR: Math.round(xs.reduce((s, r) => s + (r.netR ?? 0), 0) * 1000) / 1000 })).sort((a, b) => a.period.localeCompare(b.period));
  const avgMinutes = (xs: Array<string | null>, from: (i: number) => string) => { const d = xs.map((x, i) => (x ? (Date.parse(x) - Date.parse(from(i))) / MINUTE : null)).filter((x): x is number => x !== null); return d.length ? Math.round(d.reduce((s, x) => s + x, 0) / d.length) : null; };
  const trig = valid.filter((r) => r.entryAt);
  return {
    summary: sum(rows),
    strategyPerformance: table((r) => `${r.strategyId} v${r.strategyVersion}`),
    byProfile: table((r) => r.profile),
    targetAnalysis: {
      eligible: valid.length,
      t1HitRate: sum(rows).t1HitRate, t2HitRate: sum(rows).t2HitRate, t3HitRate: sum(rows).t3HitRate,
      stopBeforeT1: valid.length ? Math.round((1000 * valid.filter((r) => !r.t1Hit && (r.outcome === "STOP_LOSS_HIT" || r.outcome === "AMBIGUOUS")).length) / valid.length) / 10 : null,
      t1ThenStop: valid.filter((r) => r.t1Hit).length ? Math.round((1000 * valid.filter((r) => r.t1Hit && !r.t2Hit && (r.outcome === "STOP_LOSS_HIT" || r.outcome === "TRAILING_STOP_HIT")).length) / valid.filter((r) => r.t1Hit).length) / 10 : null,
      t2ThenStop: valid.filter((r) => r.t2Hit).length ? Math.round((1000 * valid.filter((r) => r.t2Hit && !r.t3Hit && (r.outcome === "STOP_LOSS_HIT" || r.outcome === "TRAILING_STOP_HIT")).length) / valid.filter((r) => r.t2Hit).length) / 10 : null,
      avgMinutesToT1: avgMinutes(trig.map((r) => r.t1At), (i) => trig[i].entryAt!), avgMinutesToT2: avgMinutes(trig.map((r) => r.t2At), (i) => trig[i].entryAt!), avgMinutesToT3: avgMinutes(trig.map((r) => r.t3At), (i) => trig[i].entryAt!),
      avgMfeR: valid.length ? Math.round((1000 * valid.reduce((s, r) => s + (r.mfeR ?? 0), 0)) / valid.length) / 1000 : null,
      avgMaeR: valid.length ? Math.round((1000 * valid.reduce((s, r) => s + (r.maeR ?? 0), 0)) / valid.length) / 1000 : null,
      byStrategy: table((r) => `${r.strategyId} · ${r.profile}`).map((x) => ({ key: x.key, eligible: x.evaluated, t1HitRate: x.t1HitRate, t2HitRate: x.t2HitRate, t3HitRate: x.t3HitRate, stopRate: x.stopRate })),
    },
    profitability: {
      ...(({ grossPnl, charges, netPnl, avgProfit, avgLoss, profitFactor, expectancy, sampleSize, sampleLabel }) => ({ grossPnl, charges, netPnl, avgProfit, avgLoss, profitFactor, expectancy, sampleSize, sampleLabel }))(sum(rows)),
      cumulativeR: curve, daily: byPeriod(10), monthly: byPeriod(7),
      longVsShort: table((r) => r.direction),
      returnOnMargin: null, returnOnMarginNote: "Not shown: no reliable historical margin data (broker margin API not integrated).",
      note: "Independent, possibly overlapping hypothetical signals - not an executable portfolio equity curve.",
    },
    signalQuality: {
      byConfidence: table((r) => confBucket(r.confidence)), byRegime: table((r) => r.marketRegime ?? "n/a"), byStrategy: table((r) => r.strategyId), byProfile: table((r) => r.profile),
      byInstrument: table((r) => r.instrument).slice(0, 30), bySegment: table((r) => (/NIFTY|SENSEX/.test(r.instrument) ? "INDEX" : "STOCK")),
      byHour: table((r) => `${istHour(r.issuedAt)}:00`), byWeekday: table((r) => weekday(r.issuedAt)), byExpiryProximity: table((r) => expiryBucket(daysToExpiry(r))), byDirection: table((r) => r.direction),
      note: "The confidence score is a setup-quality ranking, not a calibrated probability of success.",
    },
  };
}

export async function health(now = Date.now()) {
  const rows = (await prisma.futuresPrediction.findMany({ include: { evaluation: true } })).map(flatten);
  const reasons = groupBy(rows.filter((r) => r.reasonCode), (r) => r.reasonCode!);
  const delays = rows.map((r) => r.evaluationDelayMinutes).filter((x): x is number => x !== null);
  const due = rows.filter((r) => Date.parse(r.deadline) <= now || r.isFinal);
  const lastSuccess = rows.map((r) => r.lastSuccessAt).filter((x): x is string => !!x).sort().pop() ?? null;
  return {
    signals: rows.length, noData: rows.filter((r) => r.lifecycle === "NO_DATA").length, ambiguous: rows.filter((r) => r.lifecycle === "AMBIGUOUS").length,
    pendingRetries: rows.filter((r) => !r.isFinal && r.retryCount > 0).length, legacySignals: rows.filter((r) => r.legacy).length,
    reasonCodes: [...reasons].map(([code, xs]) => ({ code, count: xs.length })).sort((a, b) => b.count - a.count),
    dataCoverage: due.length ? Math.round((1000 * due.filter((r) => r.isFinal && r.lifecycle !== "NO_DATA").length) / due.length) / 10 : null,
    averageEvaluationDelayMinutes: delays.length ? Math.round(delays.reduce((s, x) => s + x, 0) / delays.length) : null,
    lastSuccessfulEvaluation: lastSuccess,
    sinceRestart: { duplicatesPrevented: stats.duplicatesPrevented, sessionSkipped: stats.sessionSkipped, cooldownSkipped: stats.cooldownSkipped, evaluationFailures: stats.failures, lastRunAt: stats.lastRunAt ? new Date(stats.lastRunAt).toISOString() : null, lastRunError: stats.lastRunError },
    missingCandles: rows.filter((r) => r.reasonCode === "HISTORICAL_CANDLES_MISSING").length,
    staleFeedIncidents: rows.filter((r) => r.reasonCode === "STALE_MARKET_DATA").length,
  };
}

/** CSV of the filtered history (every column). */
export async function exportCsv(f: SignalFilters): Promise<string> {
  const rows = await filteredRows(f);
  const cols = rows.length ? (Object.keys(rows[0]) as Array<keyof SignalRow>) : [];
  const cell = (v: unknown) => { if (v === null || v === undefined) return ""; const s = typeof v === "object" ? JSON.stringify(v) : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}

/**
 * Forward paper-trading results of RESEARCH setups, per strategy + style + side: how many were tracked, entered and
 * finished, and how they did after charges. This is the evidence that can later promote (or retire) a strategy.
 */
export async function researchSummary(now = Date.now()) {
  const rows = (await prisma.futuresPrediction.findMany({ where: { track: "RESEARCH" }, orderBy: { predictedAt: "desc" }, include: { evaluation: true } })).map(flatten);
  const groups = new Map<string, SignalRow[]>();
  for (const r of rows) groups.set(`${r.profile}:${r.strategyId}:${r.direction}`, [...(groups.get(`${r.profile}:${r.strategyId}:${r.direction}`) ?? []), r]);
  const byStrategy = [...groups].map(([key, list]) => {
    const [profile, strategyId, side] = key.split(":");
    const s = summarizeSignals(list, [30, 100, 300], now);
    return { profile, strategyId, side, tracked: list.length, open: list.filter((r) => !r.isFinal).length, evaluated: s.evaluated, winRate: s.winRate, avgNetR: s.avgNetR, profitFactor: s.profitFactor, t1HitRate: s.t1HitRate, sampleLabel: s.sampleLabel };
  }).sort((a, b) => b.tracked - a.tracked);
  const recent = rows.slice(0, 20).map((r) => ({ id: r.id, instrument: r.instrument, profile: r.profile, strategyId: r.strategyId, side: r.direction, issuedAt: r.issuedAt, lifecycle: r.lifecycle, outcome: r.outcome, netR: r.netR, netPnl: r.netPnl }));
  return { total: rows.length, byStrategy, recent };
}
