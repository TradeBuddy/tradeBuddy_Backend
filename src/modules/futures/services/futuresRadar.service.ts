import { logger } from "../../../utils/logger.js";
import { istDateKey } from "../../../utils/marketHours.js";
import { isExchangeHoliday } from "../../../services/exchangeCalendar.js";
import { isEnabled } from "../../../services/featureFlags.service.js";
import { getActive } from "../../../services/engineConfig.service.js";
import * as repo from "../repositories/futuresInstrument.repository.js";
import { aggregateTo4h, closedBars, toBars, type Timeframe } from "../calculations/candles.js";
import { FuturesSignal } from "../types/futures.types.js";
import type { Bar } from "../types/futures.types.js";
import type { FuturesQuoteDto } from "../types/marketData.types.js";
import type { FuturesPrediction } from "../types/radar.types.js";
import { RADAR_CONFIG_KEY, radarConfig, type RadarConfig } from "../configurations/radar.config.js";
import { buildFeatures } from "../strategies/features.js";
import { evaluateFutures } from "../strategies/engine.js";
import { breadthOf, marketRegime, marketToday, marketTurned, marketTrendOf, marketTrendSeries, type MarketRegimeRead } from "../calculations/regime.js";
import { gapProfile } from "../calculations/expectancy.js";
import { rankOpportunities } from "../calculations/opportunityRank.js";
import { aiReview, headlinesFor, type AiReviewDto } from "../../../services/aiSignalReview.service.js";
import { activeWorldShock, shockText, type WorldShock } from "../../../services/worldNews.service.js";
import { getRecentNews } from "../../../services/news.service.js";
import { vixChange5d as vixChange5dOf, type CalendarEvent } from "../calculations/contextFilters.js";
import { optionsContextFor, vixContext } from "./futuresOptionsContext.service.js";
import { PROFILE_TIMEFRAMES, type Profile } from "../strategies/types.js";
import { getMarketData } from "./futuresMarketData.service.js";
import { selectContractForHorizon, selectPreferredFuturesContract } from "./futuresContracts.service.js";
import { evidenceLookup, loadReplayVerdicts } from "./futuresEvidence.service.js";
import { flatten, sessionAllows, summarizeSignals } from "./futuresSignal.service.js";
import { dataStatusOf, sessionStatus } from "./futuresSession.service.js";
import { recountReadiness } from "../strategies/engine.js";
import type { ContractInfo, Eligibility, EntryTiming } from "../types/radar.types.js";
import { futuresBuyGate } from "../../../services/signalQuality.js";
import { validationGateMode } from "../../../services/validationGate.js";
import { sectorOf } from "../../../services/sector.service.js";
import { sessionFor } from "../../../services/exchangeCalendar.js";
import { isIndianMarketOpen, getSessionPhase } from "../../../utils/marketHours.js";
import { prisma } from "../../../config/database.js";
import { PAPER_CONFIG_KEY, type PaperConfig } from "../configurations/paper.config.js";
import { SIGNALS_CONFIG_KEY, type SignalsConfig } from "../configurations/signals.config.js";
import { recordPredictions } from "./futuresPrediction.service.js";
import { checkWatches } from "./futuresWatch.service.js";
import { getLatestPrediction } from "../../../services/predictionCache.js";
import { getSectorRead } from "../../../services/sector.service.js";

/**
 * Futures Opportunity Radar (spec §12, §19-§20, §28), behind FUTURES_RADAR_ENABLED (and market data).
 * Each cycle evaluates the CURRENT-month contract of every quoted underlying for each configured profile, from
 * closed spot candles (read-only from the shared Candle table) and the live futures quote. Results are shared;
 * position size is applied per user when they're read (their capital, the Futures risk budget).
 */

const DAY = 86_400_000;
/** How much stored history each interval loads - enough for warm-up on every timeframe that uses it. */
const LOOKBACK_DAYS: Record<string, number> = { "15minute": 40, "1hour": 200, day: 500, week: 1900 };
const CANDLE_CACHE_MS = 60_000;
/** The engine's read is shown only while recent (the options Radar refreshes it every scan). */
const ENGINE_PREDICTION_MAX_AGE_MS = 15 * 60_000;

const state = {
  predictions: new Map<string, FuturesPrediction>(),
  lastRunAt: null as number | null,
  lastError: null as string | null,
  running: false,
  candles: new Map<string, { at: number; bars: Bar[] }>(),
  /** Last scan's own numbers (spec §31): duration, contracts, analysed, skipped, failed. */
  lastScan: null as null | { startedAt: string; durationMs: number; contractsAvailable: number; contractsScanned: number; analysed: number; skipped: number; failed: number; session: string },
  sectors: new Map<string, { sector: string; medianChangePercent: number; direction: string; breadth: number }>(),
};

/** Read-only copy of the latest radar cycle (for research views such as the shadow Best Radar). */
export function radarSnapshot(): { predictions: FuturesPrediction[]; lastRunAt: number | null } {
  return { predictions: [...state.predictions.values()], lastRunAt: state.lastRunAt };
}

export function resetRadarState(): void {
  stability.clear();
  state.predictions.clear();
  state.candles.clear();
  Object.assign(state, { lastRunAt: null, lastError: null, running: false });
}

async function config(): Promise<RadarConfig> {
  void radarConfig;
  return (await getActive<RadarConfig>(RADAR_CONFIG_KEY)).payload;
}

/** Trading days after today up to and including expiry (0 = expiry is today). Weekends and exchange holidays excluded. */
export function tradingDaysToExpiry(expiry: string, now: number): number {
  const today = istDateKey(new Date(now));
  if (expiry <= today) return 0;
  let count = 0;
  for (let t = Date.parse(`${today}T00:00:00Z`) + DAY; t <= Date.parse(`${expiry}T00:00:00Z`); t += DAY) {
    const date = new Date(t);
    const key = date.toISOString().slice(0, 10);
    const dow = date.getUTCDay();
    if (dow !== 0 && dow !== 6 && !isExchangeHoliday(key)) count++;
  }
  return count;
}

async function storedBars(instrumentId: string, interval: string, hasVolume: boolean, now: number): Promise<Bar[]> {
  const key = `${instrumentId}:${interval}`;
  const cached = state.candles.get(key);
  if (cached && now - cached.at < CANDLE_CACHE_MS) return cached.bars;
  const rows = await repo.findCandles(instrumentId, interval, new Date(now - LOOKBACK_DAYS[interval] * DAY), new Date(now));
  const bars = toBars(rows, hasVolume);
  state.candles.set(key, { at: now, bars });
  return bars;
}

async function timeframeBars(instrumentId: string, tf: Timeframe, hasVolume: boolean, now: number): Promise<Bar[]> {
  if (tf === "4hour") return aggregateTo4h(closedBars(await storedBars(instrumentId, "1hour", hasVolume, now), "1hour", now), now);
  return closedBars(await storedBars(instrumentId, tf, hasVolume, now), tf, now);
}

/** Context-filter inputs for one cycle: high / medium-impact events in the next 4 days, India VIX's 5-session change. */
async function contextFilterInputs(now: number): Promise<{ calendar: CalendarEvent[] | undefined; vixChange5d: number | null | undefined }> {
  try {
    const rows = await prisma.marketEvent.findMany({ where: { riskLevel: { in: ["HIGH", "MEDIUM"] }, startDate: { gt: new Date(now), lte: new Date(now + 4 * 86_400_000) } }, select: { name: true, startDate: true, marketsAffected: true } });
    const calendar = rows.map((e) => ({ t: e.startDate.getTime(), name: e.name, markets: e.marketsAffected })).sort((a, b) => a.t - b.t);
    const vixId = (await repo.findIdsByKeys(["NSE_INDEX|India VIX"]))[0]?.id;
    const vixChange = vixId ? vixChange5dOf(await timeframeBars(vixId, "day", false, now)) : null;
    return { calendar, vixChange5d: vixChange };
  } catch {
    return { calendar: undefined, vixChange5d: null };
  }
}

/** Phase 6 regime read for one cycle: NIFTY daily trend history, India VIX daily bars, breadth over stock underlyings. */
async function regimeRead(quotes: Array<{ underlying: string; segment: "INDEX" | "STOCK"; quote: FuturesQuoteDto }>, ids: Map<string, string>, cfg: RadarConfig, now: number): Promise<MarketRegimeRead | null> {
  const bench = quotes.find((q) => q.underlying === cfg.marketTrendFilter.benchmark);
  const benchId = bench ? ids.get(bench.quote.spotInstrumentKey!) : undefined;
  if (!benchId) return null;
  const trendSeries = marketTrendSeries(await timeframeBars(benchId, "day", false, now), cfg.marketTrendFilter.benchmark);
  const vixId = (await repo.findIdsByKeys(["NSE_INDEX|India VIX"]))[0]?.id;
  const vixDaily = vixId ? await timeframeBars(vixId, "day", false, now) : [];
  const stockDaily: Bar[][] = [];
  for (const q of quotes) {
    const id = q.segment === "STOCK" ? ids.get(q.quote.spotInstrumentKey!) : undefined;
    if (id) stockDaily.push(await timeframeBars(id, "day", true, now));
  }
  return marketRegime({ trendSeries, vixDaily, breadth: breadthOf(stockDaily) });
}

async function eventFor(underlying: string, cfg: RadarConfig, now: number): Promise<{ available: boolean; blockingEvent: string | null }> {
  try {
    const window = cfg.eventWindowHours * 3_600_000;
    const events = await repo.findHighImpactEvents(new Date(now - window), new Date(now + window));
    const hit = events.find((e) => e.marketsAffected.length === 0 || e.marketsAffected.includes("MARKET") || e.marketsAffected.includes(underlying));
    return { available: true, blockingEvent: hit ? `${hit.name} at ${new Date(hit.startDate).toISOString().slice(11, 16)} UTC` : null };
  } catch {
    return { available: false, blockingEvent: null };
  }
}

/**
 * Spec §10: outside the exchange session (or after the intraday cutoff) a READY setup isn't actionable - it becomes a
 * WATCH "next-session setup" with the reason, its levels kept for reference. Analysis itself still runs.
 */
export function sessionAware(p: FuturesPrediction, profile: Profile, cfg: SignalsConfig, now: number): FuturesPrediction {
  if (p.signal === FuturesSignal.NO_TRADE) return p;
  const s = sessionAllows(profile, now, cfg);
  const sessionItem = { key: "session", label: profile === "INTRADAY" ? `Market open and before the ${cfg.intradayIssueCutoff} intraday cutoff` : "Market session open", group: "SESSION" as const, passed: s.ok, detail: s.ok ? "valid trading session" : s.reason === "INTRADAY_CUTOFF" ? `past the ${cfg.intradayIssueCutoff} IST cutoff` : `market closed - next session ${nextSessionOpen(now).label}` };
  if (p.readiness) {
    const items = [...p.readiness.items.filter((i) => i.key !== "session"), { ...sessionItem, state: undefined }];
    p = { ...p, readiness: recountReadiness({ ...p.readiness, items, nextStep: s.ok ? p.readiness.nextStep : p.readiness.nextStep ?? `Waiting for: ${sessionItem.label} (${sessionItem.detail})` }) };
  }
  if (s.ok) return p;
  const code = s.reason === "INTRADAY_CUTOFF" ? "INTRADAY_CUTOFF" : "MARKET_SESSION_CLOSED";
  const message = code === "INTRADAY_CUTOFF" ? `No new intraday entries after ${cfg.intradayIssueCutoff} IST - not actionable today` : "Market is closed - a setup for the next session, not an actionable signal";
  return {
    ...p, signal: FuturesSignal.NO_TRADE, positionDirection: null, status: "WATCH",
    rejectionReasons: [message, ...p.rejectionReasons],
    readiness: p.readiness ? { ...p.readiness, nextStep: `Waiting for: ${sessionItem.label} (${sessionItem.detail})` } : p.readiness,
    classification: { ...p.classification, status: "WATCH", reasonCodes: [code, ...p.classification.reasonCodes], reasons: [{ code, message }, ...p.classification.reasons] },
  };
}

/** AI second check of a Ready / Watch setup during the session (aiSignalReview.service.ts). */
function aiChecked(p: FuturesPrediction, now: number): FuturesPrediction {
  const c = p.classification;
  if (!p.session?.tradable || !c.candidateStrategyId || c.direction === "NEUTRAL" || (c.status !== "READY" && c.status !== "WATCH")) return p;
  const headlines = headlinesFor(p.instrument, now);
  const review = aiReview({
    key: `FUTURES|${p.instrument}|${p.profile}|${c.candidateStrategyId}|${c.direction}`,
    market: "FUTURES", underlying: p.instrument, strategy: c.candidateStrategyId, side: c.direction, ruleStatus: c.status, referencePrice: p.referencePrice,
    newsAt: headlines[0]?.seenAt ?? null,
    facts: () => ({
      headlines: headlines.map(({ title, at }) => ({ title, at })),
      style: p.profile, futuresPrice: p.referencePrice, spot: p.spotPrice, dayChangePercent: p.changePct, regime: p.marketRegime, openInterest: p.oiClassification,
      supporting: p.supportingFactors, contradictory: p.contradictoryFactors, prediction: p.marketView.enginePrediction?.summary ?? null,
      netRewardRisk: p.netRewardRisk, support: p.referenceLevels?.support ?? null, resistance: p.referenceLevels?.resistance ?? null, daysToExpiry: p.contractInfo?.tradingSessionsToExpiry ?? null,
    }),
  });
  return review ? applyAiReview(p, review) : p;
}

/** Attaches the AI's verdict and, when it may decide, lowers the status: Ready -> Watch, Ready / Watch -> Avoid. Never raises it. */
export function applyAiReview(p: FuturesPrediction, review: AiReviewDto): FuturesPrediction {
  const c = p.classification;
  const out = { ...p, aiReview: review };
  if (!review.applied || review.verdict === "READY" || (c.status !== "READY" && c.status !== "WATCH")) return out;
  const avoid = review.verdict === "AVOID";
  if (!avoid && c.status === "WATCH") return out;
  const code = avoid ? "AI_SAYS_AVOID" as const : "AI_SAYS_WAIT" as const;
  const message = `AI check says ${avoid ? "avoid" : "wait"}: ${review.reason}`;
  const item = { key: "ai", label: "AI check has no objection", group: "RISK" as const, passed: false, detail: review.reason };
  return {
    ...out, signal: FuturesSignal.NO_TRADE, positionDirection: null, status: avoid ? "REJECTED" : "WATCH",
    rejectionReasons: [message, ...p.rejectionReasons],
    readiness: p.readiness ? recountReadiness({ ...p.readiness, items: [...p.readiness.items, item], nextStep: `Waiting for: ${item.label} (${item.detail})` }) : p.readiness,
    classification: { ...c, status: avoid ? "AVOID" : "WATCH", reasonCodes: [code, ...c.reasonCodes.filter((x) => x !== "TODAY_IN_PROFIT" && x !== "ALL_CHECKS_PASSED")], reasons: [{ code, message }, ...c.reasons] },
  };
}

/** A new world-news shock: Ready -> Watch until the hold ends. Everything else is left as it is. */
export function applyWorldNews(p: FuturesPrediction, shock: WorldShock | null): FuturesPrediction {
  const c = p.classification;
  if (!shock || c.status !== "READY") return p;
  const code = "WORLD_NEWS" as const;
  const message = shockText(shock);
  const item = { key: "worldNews", label: "No big world news just now", group: "RISK" as const, passed: false, detail: message };
  return {
    ...p, signal: FuturesSignal.NO_TRADE, positionDirection: null, status: "WATCH",
    rejectionReasons: [message, ...p.rejectionReasons],
    readiness: p.readiness ? recountReadiness({ ...p.readiness, items: [...p.readiness.items, item], nextStep: message }) : p.readiness,
    classification: { ...c, status: "WATCH", reasonCodes: [code, ...c.reasonCodes.filter((x) => x !== "TODAY_IN_PROFIT" && x !== "ALL_CHECKS_PASSED")], reasons: [{ code, message }, ...c.reasons] },
  };
}

/** Spec §6: contract intelligence from one quote snapshot (spot and futures from the same poll). */
export function contractInfoOf(q: FuturesQuoteDto, tradable: boolean, rolloverPct: number | null, now: number): ContractInfo {
  const metadataIssue = !(Number.isInteger(q.lotSize) && q.lotSize > 0) ? `invalid lot size ${q.lotSize}` : !(q.tickSize > 0) ? `invalid tick size ${q.tickSize}` : null;
  const spread = q.bid !== null && q.ask !== null ? Math.round((q.ask - q.bid) * 100) / 100 : null;
  return {
    exchange: q.instrumentKey.split("|")[0] ?? "NSE_FO", contractMonth: q.contractMonth, expiry: q.expiry,
    calendarDaysToExpiry: q.calendarDaysToExpiry === undefined ? null : Math.max(0, Math.round(q.calendarDaysToExpiry * 10) / 10), tradingSessionsToExpiry: tradingDaysToExpiry(q.expiry, now),
    futuresPrice: q.ltp, spotPrice: q.spot, previousClose: q.prevClose, changePct: q.changePct, lotSize: q.lotSize, tickSize: q.tickSize,
    notionalValue: Math.round(q.ltp * q.lotSize), volume: q.volume, openInterest: q.oi, oiChange: q.oiChange, oiChangePct: q.oiChangePct,
    bid: q.bid, ask: q.ask, spread, spreadPct: q.spreadPct, basis: q.spot !== null ? Math.round((q.ltp - q.spot) * 100) / 100 : null,
    basisPct: q.spot ? Math.round(((q.ltp - q.spot) / q.spot) * 10_000) / 100 : null, rolloverPct, quoteAt: q.receivedAt ?? null,
    tradingStatus: tradable ? "TRADING" : "SESSION_CLOSED", metadataValid: metadataIssue === null, metadataIssue,
  };
}

/** Next exchange session from the trading calendar (special sessions and holidays included). */
export function nextSessionOpen(now: number): { at: string | null; label: string; openNow: boolean } {
  for (let d = 0; d < 15; d++) {
    const date = istDateKey(new Date(now + d * DAY));
    const s = sessionFor(date);
    if (!s) continue;
    const dayStart = Date.parse(`${date}T00:00:00+05:30`);
    const open = dayStart + s.open * 60_000;
    const close = dayStart + s.close * 60_000;
    if (now >= close) continue;
    const label = new Date(open).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
    return { at: new Date(open).toISOString(), label: now >= open ? "open now" : `${label} IST`, openNow: now >= open };
  }
  return { at: null, label: "unknown", openNow: false };
}

interface StabilityRecord { identity: string; firstAt: number; lastAt: number; consecutive: number; lastScore: number | null; readyStreak: number; grace: number; lastReady: FuturesPrediction | null; shown: string; history: Array<{ status: string; direction: string; at: string }> }
const stability = new Map<string, StabilityRecord>();
const SOFT_DOWNGRADE = new Set(["SCORE_BELOW_READY", "DIRECTION_GAP"]);

/**
 * Status hysteresis + stability tracking (spec §11). READY needs `readyConfirmations` consecutive READY scans; a READY
 * setup that only slips on score / direction gap is held READY for up to `downgradeGraceScans` scans. Any failed
 * mandatory safety check (anything other than score / gap) downgrades immediately - never held.
 */
export function applyStability(key: string, p: FuturesPrediction, cfg: RadarConfig, now: number): FuturesPrediction {
  const c = p.classification;
  const rec: StabilityRecord = stability.get(key) ?? { identity: "", firstAt: now, lastAt: now, consecutive: 0, lastScore: null, readyStreak: 0, grace: 0, lastReady: null, shown: "", history: [] };
  let shown = p;
  let held: string | null = null;
  if (c.status === "READY") {
    rec.readyStreak++;
    rec.grace = 0;
    if (rec.shown !== "READY" && rec.readyStreak < cfg.stability.readyConfirmations) {
      held = `READY on ${rec.readyStreak} of ${cfg.stability.readyConfirmations} consecutive scans - awaiting confirmation`;
      const item = { key: "stability", label: `Confirmed on ${cfg.stability.readyConfirmations} consecutive scans`, group: "STABILITY" as const, passed: false, detail: `${rec.readyStreak} of ${cfg.stability.readyConfirmations}` };
      const items = [...(p.readiness?.items ?? []), item];
      shown = { ...p, signal: FuturesSignal.NO_TRADE, positionDirection: null, status: "WATCH", rejectionReasons: [held, ...p.rejectionReasons],
        classification: { ...c, status: "WATCH", reasonCodes: ["AWAITING_CONFIRMATION", ...c.reasonCodes], reasons: [{ code: "AWAITING_CONFIRMATION", message: held }, ...c.reasons] },
        readiness: p.readiness ? recountReadiness({ ...p.readiness, items, nextStep: `Waiting for: ${item.label} (${item.detail})` }) : p.readiness };
    } else rec.lastReady = p;
  } else {
    const soft = c.reasonCodes.length > 0 && c.reasonCodes.every((x) => SOFT_DOWNGRADE.has(x)) && c.direction === rec.lastReady?.classification.direction;
    if (rec.shown === "READY" && soft && rec.grace < cfg.stability.downgradeGraceScans && rec.lastReady) {
      rec.grace++;
      held = `Held READY (${rec.grace}/${cfg.stability.downgradeGraceScans}): this scan only missed ${c.reasonCodes.join(" / ").toLowerCase().replace(/_/g, " ")}`;
      shown = rec.lastReady;
    } else {
      rec.readyStreak = 0;
      rec.grace = 0;
      rec.lastReady = null;
    }
  }
  const sc = shown.classification;
  const identity = `${sc.status}|${sc.direction}|${sc.candidateStrategyId}`;
  if (identity !== rec.identity) {
    rec.identity = identity;
    rec.firstAt = now;
    rec.consecutive = 0;
    rec.history = [...rec.history, { status: sc.status, direction: sc.direction, at: new Date(now).toISOString() }].slice(-10);
  }
  rec.consecutive++;
  rec.lastAt = now;
  const score = c.setupScore;
  const out = { ...shown, stability: { firstDetectedAt: new Date(rec.firstAt).toISOString(), lastConfirmedAt: new Date(now).toISOString(), consecutiveScans: rec.consecutive, previousScore: rec.lastScore, scoreChange: rec.lastScore === null ? null : Math.round((score - rec.lastScore) * 10) / 10, history: rec.history, held } };
  rec.lastScore = score;
  rec.shown = sc.status;
  stability.set(key, rec);
  return out;
}

/** One radar cycle. */
export async function runRadarOnce(now = Date.now()): Promise<void> {
  if (!(await isEnabled("FUTURES_RADAR_ENABLED")) || !(await isEnabled("FUTURES_MARKET_DATA_ENABLED"))) {
    if (state.predictions.size > 0) resetRadarState();
    return;
  }
  if (state.running) return;
  state.running = true;
  try {
    const cfg = await config();
    const signalCfg = (await getActive<SignalsConfig>(SIGNALS_CONFIG_KEY)).payload;
    const market = await getMarketData({ contractMonths: ["CURRENT", "NEXT"] }, now);
    // One session + feed snapshot for the whole cycle (spec §31: a consistent snapshot per scan).
    const session = sessionStatus(now);
    const feedFailing = !!market.status.lastError || !!market.status.pausedUntil;
    const started = Date.now();
    let skipped = 0;
    let failed = 0;
    const sectors = new Map<string, { sector: string; medianChangePercent: number; direction: string; breadth: number }>();
    const quotes: Array<{ underlying: string; segment: "INDEX" | "STOCK"; contracts: FuturesQuoteDto[]; quote: FuturesQuoteDto }> = market.underlyings
      .map((u) => {
        const primary = u.contracts.find((c) => c.contractMonth === "CURRENT") ?? u.contracts[0];
        return { underlying: u.underlying, segment: u.segment, contracts: u.contracts, quote: primary };
      })
      .filter((x) => x.quote && x.quote.spotInstrumentKey);
    const ids = new Map((await repo.findIdsByKeys(quotes.map((q) => q.quote.spotInstrumentKey!))).map((r) => [r.instrumentKey, r.id]));
    const next = new Map<string, FuturesPrediction>();
    // The broad market's daily trend, once per cycle: setups against it are AVOID (radar marketTrendFilter).
    const benchQuote = cfg.marketTrendFilter.enabled ? quotes.find((q) => q.underlying === cfg.marketTrendFilter.benchmark) : undefined;
    const benchId = benchQuote ? ids.get(benchQuote.quote.spotInstrumentKey!) : undefined;
    const marketTrend = !cfg.marketTrendFilter.enabled ? undefined : benchId ? marketTrendOf(await timeframeBars(benchId, "day", false, now), cfg.marketTrendFilter.benchmark) : null;
    const vix = await vixContext(now).catch(() => null);
    const { calendar, vixChange5d: vix5 } = await contextFilterInputs(now);
    const regime = await regimeRead(quotes, ids, cfg, now).catch(() => null);
    for (const { underlying, segment, contracts: underlyingContracts, quote: defaultQuote } of quotes) {
      const spotId = ids.get(defaultQuote.spotInstrumentKey!);
      if (!spotId) { skipped++; continue; }
      try {
      const hasVolume = segment === "STOCK";
      const event = await eventFor(underlying, cfg, now);
      // Read-only: the shared sector service's peer-group read (median move today, breadth).
      const sectorRead = await getSectorRead(underlying, now).catch(() => null);
      const sector = sectorRead ? { name: sectorRead.sector, direction: sectorRead.direction, medianChangePercent: sectorRead.medianChangePercent, breadth: sectorRead.breadth } : null;
      if (sectorRead) sectors.set(sectorRead.sector, { sector: sectorRead.sector, medianChangePercent: sectorRead.medianChangePercent, direction: sectorRead.direction, breadth: sectorRead.breadth });
      const rolloverPct = market.underlyings.find((u) => u.underlying === underlying)?.rolloverPct ?? null;
      const daily = await timeframeBars(spotId, "day", hasVolume, now);
      for (const profile of cfg.profiles as Profile[]) {
        // V2.3 FUT-01/02: the contract must outlive this style's holding period; none suitable -> analyse the
        // liquid default for information only, and the engine marks it AVOID (EXPIRY_UNSUITABLE) - never forced.
        const horizon = selectContractForHorizon(
          underlyingContracts,
          profile,
          { maxSpreadPercent: cfg.maxSpreadPercent, allowExpiryDayEntry: cfg.risk.allowExpiryDayEntry },
          tradingDaysToExpiry,
          now
        );
        const quote = horizon.contract ?? selectPreferredFuturesContract(
          underlyingContracts,
          profile,
          { maxSpreadPercent: cfg.maxSpreadPercent, allowExpiryDayEntry: cfg.risk.allowExpiryDayEntry },
          tradingDaysToExpiry,
          now
        ) ?? defaultQuote;
        const contractSuitability = horizon.contract
          ? { ok: true, detail: `${quote.contractMonth} ${quote.expiry}: ${tradingDaysToExpiry(quote.expiry, now)} sessions to expiry >= ${horizon.verdicts.find((v) => v.contract === quote)?.requiredSessions ?? 0} required` }
          : { ok: false, detail: horizon.reason ?? "No suitable futures contract is available for this trading horizon" };
        // Outside the session, analyse on the last valid quote (previous session) instead of calling it stale - the
        // session gate below keeps it non-actionable. While the session is open, an old quote stays STALE and blocks.
        const analysisQuote = session.tradable ? quote : { ...quote, fresh: quote.ltp > 0 };
        const tfs = PROFILE_TIMEFRAMES[profile];
        const bars = {
          entry: await timeframeBars(spotId, tfs.entry, hasVolume, now),
          confirmation: await timeframeBars(spotId, tfs.confirmation, hasVolume, now),
          primary: await timeframeBars(spotId, tfs.primary, hasVolume, now),
          daily,
        };
        const features = buildFeatures({ underlying, segment, profile, bars, quote: analysisQuote, event, sector });
        if (!features) { skipped++; continue; }
        const evidence = await evidenceLookup(profile, cfg.evidenceGate, now);
        const liveOnly = validationGateMode() === "TODAY" && session.tradable;
        // Owner decision 2026-12-23, after seeing that every futures style lost money on past data: futures go by today's
        // live checks alone. Neither past results nor today's profit so far holds them back, and intraday is read against the market's move today.
        const today = liveOnly ? () => ({ ok: true, detail: "All live checks passed", live: true }) : null;
        const market = liveOnly && marketTrend ? (profile === "INTRADAY" ? marketToday : marketTurned)(marketTrend, benchQuote?.quote.changePct) : marketTrend;
        const prediction = evaluateFutures(features, cfg, { now, todayCheck: today, tradingDaysToExpiry: tradingDaysToExpiry(quote.expiry, now), contractSuitability, evidence, marketTrend: market, vix, regime, gap: gapProfile(daily), calendar, vixChange5d: vix5, options: segment === "INDEX" ? await optionsContextFor(underlying, now).catch(() => null) : null });
        // Read-only: the prediction engine's latest read for this underlying (kept fresh by the options Radar's scans).
        const read = getLatestPrediction(underlying, ENGINE_PREDICTION_MAX_AGE_MS, now);
        prediction.marketView.enginePrediction = read
          ? { direction: read.direction, probabilityUp: read.probabilityUp, directionConfidence: read.directionConfidence, summary: read.summary, at: new Date(read.at).toISOString(), source: "Prediction engine (shared with the options Radar)" }
          : null;
        prediction.session = { status: session.status, label: session.label, tradable: session.tradable };
        prediction.lastQuoteAt = quote.receivedAt ?? null;
        // Latest verified exchange announcement matched to this underlying in the last 24h (direction not inferred).
        const news = getRecentNews(underlying).find((n) => now - Date.parse(n.publishedAt ?? n.seenAt) <= 86_400_000);
        prediction.news = news ? { title: news.title, link: news.link, source: news.source, publishedAt: news.publishedAt ?? news.seenAt } : null;
        prediction.basedOnPreviousSession = !session.tradable;
        prediction.dataStatus = dataStatusOf({
          tradable: session.tradable, hasQuote: quote.ltp > 0, quoteFresh: quote.fresh, feedFailing,
          historyOk: [features.trend.entry, features.trend.confirmation, features.trend.primary].every((t) => t.available),
          coverageOk: (prediction.technicalScore.coverage ?? 100) >= cfg.scoringPolicy.minimumCoverage,
        });
        prediction.contractInfo = contractInfoOf(quote, session.tradable, rolloverPct, now);
        next.set(`${underlying}:${profile}`, applyStability(`${underlying}:${profile}`, applyWorldNews(aiChecked(sessionAware(prediction, profile, signalCfg, now), now), activeWorldShock(now)), cfg, now));
      }
      } catch (error) {
        failed++;
        logger.warn({ error, underlying }, "Futures radar: contract evaluation failed");
      }
    }
    state.sectors = sectors;
    state.lastScan = { startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, contractsAvailable: market.status.contractsTracked, contractsScanned: quotes.length, analysed: new Set([...next.values()].map((p) => p.instrument)).size, skipped, failed, session: session.status };
    state.predictions = next;
    state.lastRunAt = now;
    await recordPredictions([...next.values()], now);
    await checkWatches(next, now);
    state.lastError = null;
  } catch (error) {
    state.lastError = error instanceof Error ? error.message : String(error);
    logger.warn({ error: state.lastError }, "Futures radar cycle failed");
  } finally {
    state.running = false;
  }
}

/**
 * Applies the Futures position-size rules (spec §28) for one user - the way the options Radar personalises: the shared
 * signal stays, and when this user can't take it (capital not set, or one lot's planned risk above their budget) it's
 * marked blocked with the reason. Risk limits are never relaxed.
 */
export function personalize(p: FuturesPrediction, capital: number | null, cfg: RadarConfig, riskPct: number = cfg.risk.riskPerTradePct): FuturesPrediction {
  if (p.signal === FuturesSignal.NO_TRADE || p.plannedRisk === null) return p;
  const budget = capital !== null && capital > 0 ? (capital * riskPct) / 100 : null;
  const checks = [...p.riskChecks];
  if (budget === null) {
    const reason = "Set your trading capital in Preferences to size this trade";
    checks.push({ check: "Position size", passed: false, detail: reason });
    return { ...p, eligibleLots: null, personalBlock: reason, riskChecks: checks };
  }
  const lots = Math.min(Math.floor(budget / p.plannedRisk), cfg.risk.maximumLotsPerTrade);
  if (lots < 1) {
    const reason = `One lot's planned risk ₹${p.plannedRisk.toFixed(0)} is above your ${riskPct}% risk budget ₹${budget.toFixed(0)}`;
    checks.push({ check: "Position size", passed: false, detail: reason });
    return { ...p, eligibleLots: 0, personalBlock: reason, riskChecks: checks };
  }
  checks.push({ check: "Position size", passed: true, detail: `${lots} lot(s) within the ₹${budget.toFixed(0)} risk budget` });
  return { ...p, eligibleLots: lots, personalBlock: null, riskChecks: checks };
}

export interface RadarQuery {
  profile?: Profile;
  segment?: "INDEX" | "STOCK";
  signal?: FuturesSignal;
  strategy?: string;
  minScore?: number;
  status?: string;
  symbol?: string;
  /** One classification status, or several joined by commas. */
  classStatus?: string;
  direction?: string;
  regime?: string;
  dataStatus?: string;
  sector?: string;
  minRewardRisk?: number;
  maxRiskPerLot?: number;
  maxMarginPerLot?: number;
}

const STATUS_GROUP: Record<string, number> = { READY: 1, WATCH: 2, EMERGING: 3, AVOID: 4, NO_TRADE: 5, DATA_UNAVAILABLE: 6 };

/**
 * Spec §18: rank inside the status group (READY always above WATCH, etc.) by configurable, explained factors.
 * Historical expectancy counts only with enough evaluated signals; otherwise it says so instead of inventing one.
 */
export function rankOf(p: FuturesPrediction, cfg: RadarConfig): NonNullable<FuturesPrediction["rank"]> {
  const w = cfg.ranking;
  const factors: string[] = [];
  const c = p.classification;
  let score = w.score * c.setupScore;
  factors.push(`setup score ${c.setupScore.toFixed(0)} × ${w.score}`);
  const rr1 = p.rewardRiskByTarget?.[0] ?? null;
  if (rr1 !== null) { const v = (w.rewardRiskT1 * Math.max(0, Math.min(rr1, 2))) / 2; score += v; factors.push(`T1 reward-to-risk 1:${rr1.toFixed(2)} → +${v.toFixed(1)}`); }
  const cons = p.stability?.consecutiveScans ?? 0;
  if (cons) { const v = (w.stability * Math.min(cons, 10)) / 10; score += v; factors.push(`stable ${cons} scans → +${v.toFixed(1)}`); }
  const sp = p.intel?.spreadPct ?? null;
  if (sp !== null) { const v = sp <= 0.02 ? w.liquidity : sp <= 0.05 ? w.liquidity / 2 : 0; score += v; factors.push(`spread ${sp.toFixed(3)}% → +${v.toFixed(1)}`); }
  const h = p.strategyHistory;
  if (h && h.evaluated >= w.minHistorySample && h.avgNetR !== null) { const v = w.history * Math.max(0, Math.min(1, h.avgNetR + 0.5)); score += v; factors.push(`history ${h.evaluated} signals, avg ${h.avgNetR.toFixed(2)}R → +${v.toFixed(1)}`); }
  else factors.push(`history: insufficient evidence (${h?.evaluated ?? 0} of ${w.minHistorySample} evaluated) - not counted`);
  if (p.dataStatus && p.dataStatus !== "LIVE" && p.dataStatus !== "HISTORICAL_ONLY") { score -= 10; factors.push(`data ${p.dataStatus.toLowerCase().replace(/_/g, " ")} → −10`); }
  // Phase 11: inside READY, an entry available now ranks above one to wait for, and above one this user can't size.
  const timing = p.entryTiming?.label;
  if (timing === "WAIT_FOR_ENTRY") { score -= 5; factors.push("outside the entry zone → −5"); }
  else if (timing === "INSUFFICIENT_CAPITAL") { score -= 10; factors.push("doesn't fit your capital → −10"); }
  return { group: STATUS_GROUP[c.status] ?? 9, score: Math.round(score * 10) / 10, factors };
}

/**
 * Phase 11 entry timing for a READY setup (null for anything else). Capital first: a setup this user can't size is
 * INSUFFICIENT_CAPITAL whatever the price. Then the price against the entry zone, measured from the better edge (the
 * low edge for a BUY, the high edge for a SELL): the better half = BEST_NOW, the rest of the zone = FAIR, outside =
 * WAIT_FOR_ENTRY (beyond the far edge = don't chase; on the near side = the setup is not confirmed at this price).
 */
export function entryTimingOf(p: Pick<FuturesPrediction, "classification" | "entryRange" | "referencePrice" | "stopLoss" | "lastQuoteAt">, eligibility: Pick<Eligibility, "riskLots" | "marginLots" | "status" | "reasons"> | null): EntryTiming | null {
  const c = p.classification;
  if (c.status !== "READY" || (c.direction !== "BUY" && c.direction !== "SELL")) return null;
  const asOf = p.lastQuoteAt ?? null;
  if (eligibility && ((eligibility.riskLots !== null && eligibility.riskLots < 1) || (eligibility.marginLots !== null && eligibility.marginLots < 1))) {
    const why = eligibility.reasons.find((r) => /risk budget|margin/i.test(r)) ?? "One lot doesn't fit your capital limits";
    return { label: "INSUFFICIENT_CAPITAL", detail: why, zonePosition: null, priceAsOf: asOf };
  }
  const { minimum: lo, maximum: hi } = p.entryRange;
  const price = p.referencePrice;
  if (lo === null || hi === null || price === null) return null;
  const width = Math.max(hi - lo, 0);
  const fromBetter = c.direction === "BUY" ? price - lo : hi - price;
  const pos = width > 0 ? fromBetter / width : fromBetter === 0 ? 0 : fromBetter > 0 ? 2 : -1;
  const r = (v: number) => Math.round(v * 100) / 100;
  const zone = `${lo}–${hi}`;
  if (pos < 0) return { label: "WAIT_FOR_ENTRY", detail: `Price ${price} is ${c.direction === "BUY" ? "below" : "above"} the entry zone ${zone} - not confirmed at this price; wait for it to come back into the zone`, zonePosition: r(pos), priceAsOf: asOf };
  if (pos > 1) return { label: "WAIT_FOR_ENTRY", detail: `Price ${price} has moved ${c.direction === "BUY" ? "above" : "below"} the entry zone ${zone} - don't chase; wait for a pullback into the zone`, zonePosition: r(pos), priceAsOf: asOf };
  if (pos <= 0.5) return { label: "BEST_NOW", detail: `Price ${price} is in the better half of the entry zone ${zone}`, zonePosition: r(pos), priceAsOf: asOf };
  return { label: "FAIR", detail: `Price ${price} is inside the entry zone ${zone}, toward the less favourable edge`, zonePosition: r(pos), priceAsOf: asOf };
}

/**
 * Spec §17: user-specific capital eligibility, separate from setup quality. Risk lots use the least favourable valid
 * entry; margin is an estimate (no broker margin API), so a setup that passes on risk is NOT_ASSESSED rather than
 * auto-approved. Only a READY setup can be eligible at all.
 */
/** Correlation group: all index futures move together; stocks group by sector (unknown sector = its own group). */
export function exposureGroupOf(x: { segment?: string | null; sector?: string | null; underlying: string }): string {
  return x.segment === "INDEX" ? "Index futures" : x.sector ? x.sector : x.underlying;
}

export function eligibilityOf(p: FuturesPrediction, input: {
  capital: number | null; riskPct: number; paper: PaperConfig | null; killSwitch: boolean;
  /** The user's open paper positions; `group` = their correlation group (exposureGroupOf). */
  openPositions: Array<{ underlying: string; direction?: string | null; group?: string | null }>;
  /** Today's / this week's paper P&L, realised + unrealised (negative = loss); null = unknown. */
  todayPnl?: number | null;
  weekPnl?: number | null;
}): Eligibility {
  const reasons: string[] = [];
  const riskPerLot = p.profitability?.netLossAtStopWorstEntry ?? p.plannedRisk ?? null;
  const notionalPerLot = p.referencePrice ? Math.round(p.referencePrice * p.lotSize) : null;
  const marginPerLot = input.paper && notionalPerLot ? Math.round((notionalPerLot * input.paper.marginPercent[p.segment]) / 100) : null;
  const capital = input.capital && input.capital > 0 ? input.capital : null;
  const riskBudget = capital ? Math.round((capital * input.riskPct) / 100) : null;
  const riskLots = riskBudget !== null && riskPerLot ? Math.floor(riskBudget / riskPerLot) : null;
  const marginLots = capital && marginPerLot && input.paper ? Math.floor((capital * input.paper.maximumMarginUtilisationPct) / 100 / marginPerLot) : null;
  const caps = [riskLots, marginLots, input.paper?.maximumLotsPerTrade ?? null].filter((x): x is number => x !== null);
  // Never a "minimum one lot": with no capital, no plan (no risk to size) or one lot above the risk budget, the size is 0.
  const sizedLots = capital && riskLots !== null && caps.length ? Math.max(0, Math.min(...caps)) : 0;
  const permittedLots = sizedLots;
  const maxOpen = input.paper?.maximumOpenPositions ?? null;
  // What one lot needs to fit both the risk setting and the share of capital that may go into margin.
  const needs = [riskPerLot && input.riskPct > 0 ? riskPerLot / (input.riskPct / 100) : null, marginPerLot && input.paper ? marginPerLot / (input.paper.maximumMarginUtilisationPct / 100) : null].filter((x): x is number => x !== null);
  const capitalForOneLot = needs.length ? Math.ceil(Math.max(...needs)) : null;
  const base = { capital, capitalForOneLot, riskBudget, riskPerLot, riskLots, marginPerLot, marginIsEstimate: true, marginLots, permittedLots: permittedLots as number | null, notionalPerLot, openPositions: input.openPositions.length, maxOpenPositions: maxOpen };
  let blocked = false;
  if (p.signal === FuturesSignal.NO_TRADE) { blocked = true; reasons.push(`Not actionable: ${p.classification.status.replace(/_/g, " ").toLowerCase()}`); }
  if (input.killSwitch) { blocked = true; reasons.push("Risk kill switch is on"); }
  if (!capital) return { status: blocked ? "BLOCKED" : "NOT_ASSESSED", reasons: [...reasons, "Set your trading capital in Preferences to assess position size"], ...base, permittedLots: 0 };
  if (riskLots !== null && riskLots < 1) { blocked = true; reasons.push(`One lot risks ₹${Math.round(riskPerLot!).toLocaleString("en-IN")} at the least favourable entry - above your ${input.riskPct}% risk budget ₹${riskBudget!.toLocaleString("en-IN")}`); }
  if (marginLots !== null && marginLots < 1) { blocked = true; reasons.push(`Estimated margin ₹${marginPerLot!.toLocaleString("en-IN")} per lot exceeds ${input.paper!.maximumMarginUtilisationPct}% of your capital`); }
  if (maxOpen !== null && input.openPositions.length >= maxOpen) { blocked = true; reasons.push(`${input.openPositions.length} of ${maxOpen} open positions already used`); }
  if (input.openPositions.some((o) => o.underlying === p.instrument)) { blocked = true; reasons.push(`You already hold a ${p.instrument} futures position`); }
  const lossLimit = input.paper ? (capital * input.paper.maximumDailyLossPct) / 100 : null;
  if (lossLimit !== null && typeof input.todayPnl === "number" && -input.todayPnl >= lossLimit) { blocked = true; reasons.push(`Today's loss ₹${Math.round(-input.todayPnl).toLocaleString("en-IN")} has reached your ${input.paper!.maximumDailyLossPct}% daily loss limit (₹${Math.round(lossLimit).toLocaleString("en-IN")}) - no new trades today`); }
  const weekLimit = input.paper?.maximumWeeklyLossPct ? (capital * input.paper.maximumWeeklyLossPct) / 100 : null;
  if (weekLimit !== null && typeof input.weekPnl === "number" && -input.weekPnl >= weekLimit) { blocked = true; reasons.push(`This week's loss ₹${Math.round(-input.weekPnl).toLocaleString("en-IN")} has reached your ${input.paper!.maximumWeeklyLossPct}% weekly loss limit (₹${Math.round(weekLimit).toLocaleString("en-IN")}) - no new trades until next week`); }
  const side = p.signal === FuturesSignal.BUY ? "LONG" : p.signal === FuturesSignal.SELL ? "SHORT" : null;
  const group = exposureGroupOf({ segment: p.segment, sector: p.sector, underlying: p.instrument });
  const twin = side ? input.openPositions.find((o) => o.underlying !== p.instrument && o.direction === side && o.group === group) : undefined;
  if (twin) { blocked = true; reasons.push(`Correlated exposure: you already hold a ${side} in ${twin.underlying} (${group}) - one position per group and direction`); }
  if (blocked) return { status: "BLOCKED", reasons, ...base, permittedLots: 0 };
  reasons.push(`${permittedLots} lot${permittedLots === 1 ? "" : "s"} fit your risk budget; margin ₹${marginPerLot?.toLocaleString("en-IN") ?? "?"} per lot is an estimate - confirm with your broker before trading`);
  return { status: "NOT_ASSESSED", reasons, ...base };
}

/**
 * The per-user buy gate on a READY setup. Only a verdict on the SETUP (recommendations off, SELL off) holds it at WATCH.
 * Too little (or no) saved capital says nothing about the setup: futures lots are large, so holding on it hid every READY
 * from nearly every user. It stays READY, and the size (0 lots, capital needed) is carried by eligibility / buyGate.
 */
export function applyBuyGate<T extends Pick<FuturesPrediction, "classification">>(p: T, gate: FuturesPrediction["buyGate"]): T {
  const holds = (gate?.reasons ?? []).filter((r) => r.code !== "INSUFFICIENT_CAPITAL");
  if (!holds.length || p.classification.status !== "READY") return p;
  return { ...p, classification: { ...p.classification, status: "WATCH", reasonCodes: [...p.classification.reasonCodes, ...holds.map((r) => r.code)], reasons: [...p.classification.reasons, ...holds] } };
}

/**
 * The share of capital one futures trade may risk on the Radar: the user's own "Max risk per trade" from Preferences
 * (0.1-5%, 1% when unset) - the same setting the Options Radar uses. The auto-pilot trades practice
 * money and is sized from that account instead (futuresAutoPilot.service.ts).
 */
export const userRiskPct = (pct: number | null | undefined) => (pct && Number.isFinite(pct) && pct > 0 ? Math.min(pct, 5) : 1);

export async function getRadar(userId: string, query: RadarQuery = {}) {
  const cfg = await config();
  const user = await repo.findUserCapital(userId);
  const capital = user?.accountCapital ?? null;
  const riskPct = userRiskPct(user?.maxRiskPerTradePercent);
  const context = await radarContext();
  const paper = (await getActive<PaperConfig>(PAPER_CONFIG_KEY).catch(() => null))?.payload ?? null;
  const openRows = await prisma.futuresPaperPosition.findMany({ where: { userId, status: "OPEN" }, select: { underlying: true, direction: true, segment: true } }).catch(() => []);
  const sectorByInstrument = new Map([...state.predictions.values()].map((x) => [x.instrument, x.sector ?? null]));
  const openPositions = openRows.map((o) => ({ ...o, group: exposureGroupOf({ segment: o.segment, sector: sectorByInstrument.get(o.underlying) ?? null, underlying: o.underlying }) }));
  // Lazy import: the paper service imports this module (tradingDaysToExpiry).
  const pnl = await import("./futuresPaper.service.js").then((m) => m.paperPnlWindows(userId)).catch(() => null);
  const todayPnl = pnl?.today ?? null;
  const weekPnl = pnl?.week ?? null;
  const now = Date.now();
  const all = [...state.predictions.values()]
    .map((p) => personalize(p, capital, cfg, riskPct))
    .map((p) => {
      const out = {
        ...p,
        activeSignal: context.active.get(`${p.instrument}:${p.profile}`) ?? null,
        strategyHistory: context.history.get(`${p.strategyId ?? p.classification.candidateStrategyId}:${p.profile}`) ?? null,
        marginEstimatePerLot: paper && p.referencePrice ? Math.round((p.referencePrice * p.lotSize * paper.marginPercent[p.segment]) / 100) : null,
        tradingDaysToExpiry: tradingDaysToExpiry(p.expiry, now),
      };
      const eligibility = eligibilityOf(out, { capital, riskPct, paper, openPositions, killSwitch: cfg.risk.killSwitch, todayPnl, weekPnl });
      // Spec §13 #13 / #14: duplicate active setup and the user's capital limits join the readiness checklist.
      const extra = [
        { key: "duplicate", label: "No duplicate active setup", group: "RISK" as const, passed: !(out.activeSignal && out.activeSignal.strategyId === (out.strategyId ?? out.classification.candidateStrategyId) && out.activeSignal.signal === out.classification.direction), detail: out.activeSignal ? `active signal ${out.activeSignal.signal} ${out.activeSignal.strategyId} (${out.activeSignal.lifecycle.toLowerCase().replace(/_/g, " ")})` : "none" },
        { key: "capital", label: "Margin and risk limits (your capital)", group: "CAPITAL" as const, passed: eligibility.status === "BLOCKED" && out.signal !== FuturesSignal.NO_TRADE ? false : eligibility.status === "NOT_ASSESSED" && !capital ? null : eligibility.riskLots !== null ? eligibility.riskLots >= 1 : null, detail: eligibility.reasons[eligibility.reasons.length - 1] ?? "" },
      ];
      const readiness = out.readiness ? recountReadiness({ ...out.readiness, items: [...out.readiness.items.filter((i) => i.key !== "duplicate" && i.key !== "capital"), ...extra] }) : out.readiness;
      // C2 / C3 hold a READY at WATCH (validation modes other than TODAY); C4 (capital) only sizes it - see applyBuyGate.
      const buyGate = out.classification.direction === "NEUTRAL" ? null : futuresBuyGate({ side: out.classification.direction, riskPerLot: eligibility.riskPerLot, riskPct, capital });
      const gated = applyBuyGate(out, buyGate);
      const withAll = { ...gated, readiness, eligibility, buyGate, entryTiming: entryTimingOf(gated, eligibility) };
      return { ...withAll, rank: rankOf(withAll, cfg) };
    });
  const classStatuses = query.classStatus ? new Set(query.classStatus.split(",")) : null;
  const items = all
    .filter((p) =>
      (!query.profile || p.profile === query.profile) &&
      (!query.segment || p.segment === query.segment) &&
      (!query.signal || p.signal === query.signal) &&
      (!query.strategy || p.strategyId === query.strategy || p.classification.candidateStrategyId === query.strategy || p.strategies.some((s) => s.id === query.strategy && s.eligible)) &&
      (query.minScore === undefined || Math.max(p.technicalScore.buy, p.technicalScore.sell) >= query.minScore) &&
      (!query.status || p.status === query.status) &&
      (!classStatuses || classStatuses.has(p.classification.status)) &&
      (!query.direction || p.classification.direction === query.direction) &&
      (!query.regime || p.marketRegime.directional === query.regime) &&
      (!query.dataStatus || p.dataStatus === query.dataStatus) &&
      (!query.sector || sectorOf(p.instrument) === query.sector) &&
      (query.minRewardRisk === undefined || (p.rewardRiskByTarget?.[0] ?? -1) >= query.minRewardRisk) &&
      (query.maxRiskPerLot === undefined || (p.plannedRisk !== null && p.plannedRisk <= query.maxRiskPerLot)) &&
      (query.maxMarginPerLot === undefined || (p.marginEstimatePerLot != null && p.marginEstimatePerLot <= query.maxMarginPerLot)) &&
      (!query.symbol || p.instrument === query.symbol))
    .sort((a, b) => a.rank.group - b.rank.group || b.rank.score - a.rank.score);
  // The scope of the counts: the same profile as the table (scanned) and exactly the table's filters (visible).
  const scope = all.filter((p) => !query.profile || p.profile === query.profile);
  return {
    status: {
      lastRunAt: state.lastRunAt ? new Date(state.lastRunAt).toISOString() : null, lastError: state.lastError, evaluated: state.predictions.size, evaluationSeconds: cfg.evaluationSeconds,
      capitalSet: capital !== null && capital > 0, riskPerTradePct: riskPct, evidenceGate: cfg.evidenceGate,
      ...(await radarSummary(cfg, items, scope)),
      market: await marketStatus(),
      overview: overviewOf(scope, context.active.size, cfg),
    },
    items,
    // Across every contract and style (not just this table's filters): validated vs research vs top-5 monitor.
    ranking: rankOpportunities(all.filter((p) => p.referencePrice !== null).map((p) => ({ instrument: p.instrument, profile: p.profile, contract: p.contract, expiry: p.expiry, segment: p.segment, lotSize: p.lotSize, referencePrice: p.referencePrice as number, classStatus: p.classification.status, classDirection: p.classification.direction, expectancy: p.expectancy })), {
      cfg, capital, riskPct,
      marginPercent: paper?.marginPercent ?? { INDEX: 12, STOCK: 20 }, maxMarginUtilisationPct: paper?.maximumMarginUtilisationPct ?? 50, maxLotsPerTrade: paper?.maximumLotsPerTrade ?? 1,
    }),
  };
}

/** Spec §4 market intelligence overview - every number from this cycle's evaluations. */
function overviewOf(scope: FuturesPrediction[], activeSignals: number, cfg: RadarConfig) {
  const byInstrument = new Map(scope.map((p) => [p.instrument, p]));
  const leans = [...byInstrument.values()].map((p) => p.marketView.lean);
  const index = byInstrument.get("NIFTY") ?? null;
  const sectors = [...state.sectors.values()].sort((a, b) => b.medianChangePercent - a.medianChangePercent);
  const scan = state.lastScan;
  return {
    breadth: { bullish: leans.filter((l) => l === "BULLISH").length, bearish: leans.filter((l) => l === "BEARISH").length, neutral: leans.filter((l) => l === "NEUTRAL").length },
    marketRegime: index ? { basis: "NIFTY", directional: index.marketRegime.directional, volatility: index.marketRegime.volatility } : null,
    strongestSectors: sectors.slice(0, 3), weakestSectors: sectors.slice(-3).reverse(),
    contractsAvailable: scan?.contractsAvailable ?? null, contractsScanned: scan?.contractsScanned ?? null, analysed: scan?.analysed ?? null,
    unavailable: scope.filter((p) => p.classification.status === "DATA_UNAVAILABLE").length, skipped: scan?.skipped ?? null, failed: scan?.failed ?? null,
    scanDurationMs: scan?.durationMs ?? null, activeSignals,
    nextScanAt: state.lastRunAt ? new Date(state.lastRunAt + cfg.evaluationSeconds * 1000).toISOString() : null,
  };
}

/** Market session + data freshness for the status bar (spec: open/closed, last update, last scan, next session). */
async function marketStatus() {
  const now = Date.now();
  let lastQuoteAt: string | null = null;
  try { lastQuoteAt = (await getMarketData({ contractMonths: ["CURRENT"] }, now)).status.lastSuccessAt; } catch { /* market data off */ }
  const next = nextSessionOpen(now);
  return {
    open: isIndianMarketOpen(new Date(now)), phase: getSessionPhase(new Date(now)), lastQuoteAt, lastScanAt: state.lastRunAt ? new Date(state.lastRunAt).toISOString() : null,
    quoteAgeSeconds: lastQuoteAt ? Math.round((now - Date.parse(lastQuoteAt)) / 1000) : null, nextSession: next,
  };
}

const contextCache = { at: 0, value: { active: new Map(), history: new Map() } as { active: Map<string, FuturesPrediction["activeSignal"]>; history: Map<string, FuturesPrediction["strategyHistory"]> } };
/** Live signals (entry pending / active) and each strategy + profile's evaluated record - cached for a minute. */
async function radarContext() {
  const now = Date.now();
  if (now - contextCache.at < 60_000) return contextCache.value;
  const active = new Map<string, FuturesPrediction["activeSignal"]>();
  const history = new Map<string, FuturesPrediction["strategyHistory"]>();
  try {
    // Published signals only: research forward paper trades never show as an "earlier call" or count in history.
    const locks = await prisma.futuresActiveSetup.findMany({ where: { NOT: { setupKey: { startsWith: "RESEARCH|" } } }, select: { predictionId: true } });
    const live = locks.length ? await prisma.futuresPrediction.findMany({ where: { id: { in: locks.map((l) => l.predictionId) } }, include: { evaluation: true } }) : [];
    for (const r of live) active.set(`${r.underlying}:${r.profile}`, { id: r.id, signal: r.signal, strategyId: r.strategyId, lifecycle: r.evaluation?.lifecycleStatus ?? "PENDING_ENTRY", entryStatus: r.evaluation?.entryStatus ?? "PENDING", entryPrice: r.evaluation?.entryPrice ? Number(r.evaluation.entryPrice) : null, issuedAt: r.predictedAt.toISOString() });
    const all = (await prisma.futuresPrediction.findMany({ where: { track: "SIGNAL" }, include: { evaluation: true } })).map(flatten);
    const groups = new Map<string, ReturnType<typeof flatten>[]>();
    for (const r of all) groups.set(`${r.strategyId}:${r.profile}`, [...(groups.get(`${r.strategyId}:${r.profile}`) ?? []), r]);
    for (const [k, rows] of groups) { const s = summarizeSignals(rows, [30, 100, 300], now); history.set(k, { evaluated: s.evaluated, winRate: s.winRate, avgNetR: s.avgNetR, profitFactor: s.profitFactor, t1HitRate: s.t1HitRate, maxDrawdownR: s.maxDrawdownR, sampleLabel: s.sampleLabel }); }
  } catch (error) {
    logger.warn({ error }, "Futures radar context unavailable");
  }
  contextCache.at = now;
  contextCache.value = { active, history };
  return contextCache.value;
}

/** Summary cards (spec §16): instruments scanned, counts per status and direction, validated strategies, data health. */
async function radarSummary(cfg: RadarConfig, visible: FuturesPrediction[] = [...state.predictions.values()], scanned: FuturesPrediction[] = [...state.predictions.values()]) {
  const all = scanned;
  const tally = (xs: FuturesPrediction[]) => {
    const c = (f: (p: FuturesPrediction) => boolean) => xs.filter(f).length;
    return { READY: c((p) => p.classification.status === "READY"), WATCH: c((p) => p.classification.status === "WATCH"), EMERGING: c((p) => p.classification.status === "EMERGING"), AVOID: c((p) => p.classification.status === "AVOID"), NO_TRADE: c((p) => p.classification.status === "NO_TRADE"), DATA_UNAVAILABLE: c((p) => p.classification.status === "DATA_UNAVAILABLE"), BUY: c((p) => p.classification.direction === "BUY"), SELL: c((p) => p.classification.direction === "SELL"), total: xs.length };
  };
  const count = (f: (p: FuturesPrediction) => boolean) => all.filter(f).length;
  let validatedStrategies = 0;
  try {
    const verdicts = await loadReplayVerdicts();
    validatedStrategies = [...verdicts.entries()].filter(([k, v]) => cfg.profiles.includes(k.split(":")[0] as Profile) && cfg.enabledStrategies.includes(k.split(":")[1] as never) && (v.status === "VALIDATED" || v.status === "CONDITIONALLY_VALIDATED")).length;
  } catch {
    // no replay yet
  }
  const stale = count((p) => p.classification.status === "DATA_UNAVAILABLE");
  return {
    instrumentsScanned: new Set(all.map((p) => p.instrument)).size,
    /** Same query scope as the table: `visibleCounts` = exactly the rows returned; `counts` = everything scanned for the profile. */
    visibleCounts: tally(visible),
    counts: {
      READY: count((p) => p.classification.status === "READY"), WATCH: count((p) => p.classification.status === "WATCH"), EMERGING: count((p) => p.classification.status === "EMERGING"),
      AVOID: count((p) => p.classification.status === "AVOID"), NO_TRADE: count((p) => p.classification.status === "NO_TRADE"), DATA_UNAVAILABLE: stale,
      BUY: count((p) => p.classification.direction === "BUY"), SELL: count((p) => p.classification.direction === "SELL"),
    },
    validatedStrategies,
    dataHealth: { status: state.lastError ? "DEGRADED" : stale > all.length / 2 ? "STALE" : all.length ? "OK" : "NO_DATA", dataUnavailable: stale, lastError: state.lastError },
  };
}

/** For the worker: the configured cadence. */
export async function radarIntervalSeconds(): Promise<number> {
  try {
    return (await config()).evaluationSeconds;
  } catch {
    return 60;
  }
}
