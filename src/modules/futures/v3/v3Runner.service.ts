import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "../../../config/database.js";
import { env } from "../../../config/env.js";
import * as repo from "../repositories/futuresInstrument.repository.js";
import { aggregateTo4h, barCloseTime, closedBars, toBars, type Timeframe } from "../calculations/candles.js";
import { radarConfigSchema } from "../configurations/radar.config.js";
import { signalsConfigSchema } from "../configurations/signals.config.js";
import { backtestConfigSchema } from "../configurations/backtest.config.js";
import { marketDataConfigSchema } from "../configurations/marketData.config.js";
import { PROFILE_TIMEFRAMES, type Features, type Profile, type Side } from "../strategies/types.js";
import type { Bar } from "../types/futures.types.js";
import { listContracts } from "../services/futuresContracts.service.js";
import { scanSymbolSets, type ReplayScan } from "../replay/scanner.js";
import { seriesContext, simulate, toRecommendations, type Recommendation, type Scenario } from "../replay/simulate.js";
import { futuresContextAt, lastClosedMinute, sectorReadAt } from "../replay/historicalContext.js";
import { ALL_STRATEGIES } from "../strategies/catalog.js";
import { sectorOf } from "../../../services/sector.service.js";
import { selectContractAtTime, type ContractCandidateData } from "./contractSelection.js";
import { computeDetailedCosts, evaluateCostScenarios } from "./costEngine.js";
import { evaluateExitModels, type ExitCohortItem } from "./exitEngine.js";
import {
  createImbalanceTracker,
  evaluateQualityFactorPredictiveness,
  extractQualityFactors,
  recordScanImbalance,
} from "./qualityAndImbalance.js";
import {
  filterCohortForPortfolioStrategy,
  PORTFOLIO_CAPITALS,
  simulatePortfolioV3,
} from "./portfolioEngine.js";
import { getForwardShadowSummary } from "./forwardShadow.service.js";
import {
  V3_VALIDATION_STANDARDS,
  type PortfolioStrategyId,
  type RankingMethodId,
  type V3TradeRecord,
} from "./types.js";
import type { CandleOI } from "./types_internal.js";

const DAY = 86_400_000;
const IST = 19_800_000;
const TF_MIN: Record<string, number> = { "15minute": 15, "1hour": 60, "4hour": 240 };
const istDate = (t: number) => new Date(t + IST).toISOString().slice(0, 10);

const PRIORITY_COHORTS = new Set([
  "FUT-02:SWING:BUY",
  "FUT-10:SWING:BUY",
  "FUT-11:SWING:BUY",
  "FUT-14:SWING:BUY",
  "FUT-10:INTRADAY:BUY",
  "FUT-11:INTRADAY:BUY",
  "FUT-07:INTRADAY:BUY",
]);

function summarizeCohort(trades: V3TradeRecord[], forwardTrades: number, dataCoveragePct: number) {
  const completed = trades.filter((t) => t.lifecycle === "COMPLETED");
  const open = trades.filter((t) => t.lifecycle === "OPEN");
  const expired = trades.filter((t) => t.lifecycle === "EXPIRED");
  const untriggered = trades.filter((t) => t.lifecycle === "UNTRIGGERED");
  const invalidated = trades.filter((t) => t.lifecycle === "INVALIDATED");
  const insufficient = trades.filter((t) => t.lifecycle === "INSUFFICIENT_DATA");

  const wins = completed.filter((t) => t.realisedPnl > 0);
  const losses = completed.filter((t) => t.realisedPnl < 0);
  const realisedPnl = Math.round(completed.reduce((s, t) => s + t.realisedPnl, 0));
  const unrealisedPnl = Math.round(open.reduce((s, t) => s + t.unrealisedPnl, 0));
  const winSum = wins.reduce((s, t) => s + t.realisedPnl, 0);
  const lossSum = losses.reduce((s, t) => s + Math.abs(t.realisedPnl), 0);
  const pf = lossSum > 0 ? Math.round((winSum / lossSum) * 100) / 100 : null;
  const avgR = completed.length > 0
    ? Math.round((completed.reduce((s, t) => s + (t.rMultiple ?? 0), 0) / completed.length) * 1000) / 1000
    : null;
  const netExpectancy = completed.length > 0 ? Math.round(realisedPnl / completed.length) : null;
  const totalCharges = Math.round(completed.reduce((s, t) => s + t.costs.totalCharges, 0));

  let eq = 0;
  let peak = 0;
  let maxDd = 0;
  for (const t of [...completed].sort((a, b) => (a.exitTime ?? 0) - (b.exitTime ?? 0))) {
    eq += t.realisedPnl;
    peak = Math.max(peak, eq);
    maxDd = Math.max(maxDd, peak - eq);
  }
  const ddPct = (maxDd / V3_VALIDATION_STANDARDS.referenceCapital) * 100;

  // Walk-forward 6 windows on completed trades
  let wfPct: number | null = null;
  if (completed.length >= 2) {
    const times = completed.map((t) => t.entryTime ?? t.signalTime);
    const minT = Math.min(...times);
    const maxT = Math.max(...times);
    const width = Math.max(1, (maxT - minT) / V3_VALIDATION_STANDARDS.walkForwardWindows);
    let tradedW = 0;
    let profW = 0;
    for (let k = 0; k < V3_VALIDATION_STANDARDS.walkForwardWindows; k++) {
      const f = minT + k * width;
      const to = f + width;
      const w = completed.filter((t) => {
        const et = t.entryTime ?? t.signalTime;
        return et >= f && (k === V3_VALIDATION_STANDARDS.walkForwardWindows - 1 ? et <= to : et < to);
      });
      if (w.length > 0) {
        tradedW++;
        if (w.reduce((s, x) => s + x.realisedPnl, 0) > 0) profW++;
      }
    }
    wfPct = tradedW > 0 ? Math.round((profW / tradedW) * 1000) / 10 : null;
  }

  let verdict: "CANDIDATE_FOR_ADMIN_APPROVAL" | "FAILED" | "INSUFFICIENT_DATA" = "FAILED";
  const reasons: string[] = [];
  if (completed.length < V3_VALIDATION_STANDARDS.minCompletedTrades) {
    verdict = "INSUFFICIENT_DATA";
    reasons.push(`${completed.length} completed trades < ${V3_VALIDATION_STANDARDS.minCompletedTrades}`);
  } else {
    if ((pf ?? 0) < V3_VALIDATION_STANDARDS.minProfitFactor) reasons.push(`PF ${pf ?? "n/a"} < ${V3_VALIDATION_STANDARDS.minProfitFactor}`);
    if ((netExpectancy ?? -1) <= V3_VALIDATION_STANDARDS.minNetExpectancy) reasons.push(`Net expectancy ₹${netExpectancy} <= 0`);
    if ((avgR ?? -1) <= V3_VALIDATION_STANDARDS.minAvgNetR) reasons.push(`Avg net R ${avgR} <= 0`);
    if ((wfPct ?? 0) < V3_VALIDATION_STANDARDS.minProfitableWindowsPct) reasons.push(`WF windows ${wfPct ?? 0}% < ${V3_VALIDATION_STANDARDS.minProfitableWindowsPct}%`);
    if (ddPct > V3_VALIDATION_STANDARDS.maxDrawdownPct) reasons.push(`DD ${ddPct.toFixed(1)}% > ${V3_VALIDATION_STANDARDS.maxDrawdownPct}%`);
    if (dataCoveragePct < V3_VALIDATION_STANDARDS.minDataCoveragePct) reasons.push(`Data coverage ${dataCoveragePct.toFixed(1)}% < ${V3_VALIDATION_STANDARDS.minDataCoveragePct}%`);
    if (forwardTrades < V3_VALIDATION_STANDARDS.minForwardTrades) reasons.push(`Forward trades ${forwardTrades} < ${V3_VALIDATION_STANDARDS.minForwardTrades}`);
    if (reasons.length === 0) verdict = "CANDIDATE_FOR_ADMIN_APPROVAL";
  }

  return {
    completedTrades: completed.length,
    openTrades: open.length,
    expiredOpportunities: expired.length,
    untriggeredOpportunities: untriggered.length,
    invalidatedOpportunities: invalidated.length,
    insufficientDataOpportunities: insufficient.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: completed.length > 0 ? Math.round((wins.length / completed.length) * 1000) / 10 : null,
    realisedPnl,
    unrealisedPnl,
    profitFactor: pf,
    avgNetR: avgR,
    netExpectancy,
    totalCharges,
    maxDrawdown: Math.round(maxDd),
    maxDrawdownPct: Math.round(ddPct * 10) / 10,
    profitableWindowsPct: wfPct,
    verdict,
    reasons,
  };
}

export async function runV3PortfolioValidation(opts?: { profiles?: Profile[]; outDir?: string }) {
  const now = Date.now();
  const radar = radarConfigSchema.parse({});
  const sig = signalsConfigSchema.parse({});
  const bt = backtestConfigSchema.parse({});
  const md = marketDataConfigSchema.parse({});
  const profiles: Profile[] = opts?.profiles ?? ["INTRADAY", "SWING", "POSITIONAL"];
  const outDir = opts?.outDir ?? path.resolve("storage", "futures-v3", new Date(now).toISOString().replace(/[:.]/g, "-"));
  mkdirSync(outDir, { recursive: true });

  const allContracts = (await listContracts(now)).filter((c) => c.spotInstrumentKey);
  const spotKeys = [...new Set(allContracts.map((c) => c.spotInstrumentKey!))];
  const futKeys = [...new Set(allContracts.map((c) => c.instrumentKey))];

  const [spotInstRows, futInstRows] = await Promise.all([
    prisma.instrument.findMany({ where: { instrumentKey: { in: spotKeys } }, select: { id: true, instrumentKey: true } }),
    prisma.instrument.findMany({ where: { instrumentKey: { in: futKeys } }, select: { id: true, instrumentKey: true } }),
  ]);
  const spotIds = new Map(spotInstRows.map((r) => [r.instrumentKey, r.id]));
  const futIds = new Map(futInstRows.map((r) => [r.instrumentKey, r.id]));

  const cache = new Map<string, Bar[]>();
  const load = async (id: string, tf: Timeframe, hasVolume: boolean): Promise<Bar[]> => {
    const key = tf === "4hour" ? "1hour" : tf;
    const ck = `${id}:${key}:${hasVolume}`;
    if (!cache.has(ck)) {
      cache.set(ck, closedBars(toBars(await repo.findCandles(id, key, new Date(now - 1900 * DAY), new Date(now)), hasVolume), key as Timeframe, now));
    }
    return tf === "4hour" ? aggregateTo4h(cache.get(ck)!, now) : cache.get(ck)!;
  };

  const minCache = new Map<string, CandleOI[]>();
  const loadMinutes = async (id: string): Promise<CandleOI[]> => {
    if (minCache.has(id)) return minCache.get(id)!;
    const rows = await prisma.candle.findMany({
      where: { instrumentId: id, interval: "1minute", timestamp: { gte: new Date(Date.parse("2026-09-25")) } },
      orderBy: { timestamp: "asc" },
      select: { timestamp: true, open: true, high: true, low: true, close: true, volume: true, openInterest: true },
    });
    const out = rows
      .map((r) => ({ time: r.timestamp.getTime(), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume), oi: r.openInterest === null ? null : Number(r.openInterest) }))
      .filter((b) => b.time + 60_000 <= now);
    minCache.set(id, out);
    return out;
  };

  const dayOICache = new Map<string, CandleOI[]>();
  const loadDailyOI = async (id: string): Promise<CandleOI[]> => {
    if (dayOICache.has(id)) return dayOICache.get(id)!;
    const rows = await prisma.candle.findMany({
      where: { instrumentId: id, interval: "day" },
      orderBy: { timestamp: "asc" },
      select: { timestamp: true, open: true, high: true, low: true, close: true, volume: true, openInterest: true },
    });
    const out = rows
      .map((r) => ({ time: r.timestamp.getTime(), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume), oi: r.openInterest === null ? null : Number(r.openInterest) }))
      .filter((b) => istDate(b.time) < istDate(now));
    dayOICache.set(id, out);
    return out;
  };

  const byUnderlying = new Map<string, typeof allContracts>();
  for (const c of allContracts) {
    if (!byUnderlying.has(c.underlying)) byUnderlying.set(c.underlying, []);
    byUnderlying.get(c.underlying)!.push(c);
  }

  const events = await repo.findHighImpactEvents(new Date(now - 1900 * DAY), new Date(now + DAY));
  const eventAt = (t: number, u: string) => {
    const hit = events.find((e) => Math.abs(new Date(e.startDate).getTime() - t) <= radar.eventWindowHours * 3_600_000 && (e.marketsAffected.length === 0 || e.marketsAffected.includes("MARKET") || e.marketsAffected.includes(u)));
    return { available: true, blockingEvent: hit ? hit.name : null };
  };
  const niftyId = spotIds.get(allContracts.find((c) => c.underlying === "NIFTY")?.spotInstrumentKey ?? "");
  const marketDaily = niftyId ? await load(niftyId, "day", false) : undefined;
  const calendar = (await prisma.marketEvent.findMany({ where: { riskLevel: { in: ["HIGH", "MEDIUM"] } }, select: { startDate: true, name: true, marketsAffected: true } }))
    .map((e) => ({ t: e.startDate.getTime(), name: e.name, markets: e.marketsAffected })).sort((a, b) => a.t - b.t);
  const vixId = (await repo.findIdsByKeys(["NSE_INDEX|India VIX"]))[0]?.id;
  const vixDaily = vixId ? await load(vixId, "day", false) : [];

  const spotMin = new Map<string, CandleOI[]>();
  for (const [u, cs] of byUnderlying) {
    const sid = spotIds.get(cs[0].spotInstrumentKey!);
    if (sid) spotMin.set(u, await loadMinutes(sid));
  }

  const imbalance = createImbalanceTracker();
  const v3Trades: V3TradeRecord[] = [];
  const m1Trades: V3TradeRecord[] = [];
  const m2Trades: V3TradeRecord[] = [];
  const m3Trades: V3TradeRecord[] = [];
  const exitCohort: ExitCohortItem[] = [];
  const finniftyReasons: string[] = [];

  let totalScans = 0;
  let oiAvail = 0;
  let basisAvail = 0;
  let sectorAvail = 0;

  const S0: Scenario = { id: "V3", label: "V3", entry: "ENTRY_ZONE", stop: { kind: "ORIGINAL" }, exit: { kind: "ORIGINAL" }, slippageBps: 2, charges: true };

  for (const profile of profiles) {
    const tfs = PROFILE_TIMEFRAMES[profile];
    const sets = ALL_STRATEGIES.map((s) => ({ key: s.id, enabled: [s.id], keep: (x: ReplayScan) => x.classStatus === "READY" }));

    for (const [underlying, uContracts] of byUnderlying) {
      const currentMeta = uContracts.find((c) => c.contractMonth === "CURRENT") ?? uContracts[0];
      const sid = spotIds.get(currentMeta.spotInstrumentKey!);
      const currentFid = futIds.get(currentMeta.instrumentKey);
      if (!sid || !currentFid) {
        if (underlying === "FINNIFTY") finniftyReasons.push("Missing spot or futures instrument row");
        continue;
      }

      const candidates: ContractCandidateData[] = [];
      for (const cm of uContracts) {
        const fid = futIds.get(cm.instrumentKey);
        if (!fid) continue;
        candidates.push({
          meta: cm,
          instrumentId: fid,
          minuteBars: await loadMinutes(fid),
          dailyBars: await loadDailyOI(fid),
        });
      }

      const hasVolume = currentMeta.segment === "STOCK";
      const spot = {
        entry: await load(sid, tfs.entry, hasVolume),
        confirmation: await load(sid, tfs.confirmation, hasVolume),
        primary: await load(sid, tfs.primary, hasVolume),
        daily: await load(sid, "day", hasVolume),
      };
      const fut = {
        entry: await load(currentFid, tfs.entry, true),
        confirmation: await load(currentFid, tfs.confirmation, true),
        primary: await load(currentFid, tfs.primary, true),
        daily: await load(currentFid, "day", true),
      };
      const isHtf = (tf: Timeframe) => tf === "day" || tf === "week";
      const hyb = {
        entry: isHtf(tfs.entry) ? spot.entry : fut.entry,
        confirmation: isHtf(tfs.confirmation) ? spot.confirmation : fut.confirmation,
        primary: isHtf(tfs.primary) ? spot.primary : fut.primary,
        daily: spot.daily,
      };

      const ready = (arr: Bar[], tf: Timeframe) => (arr.length >= 60 ? barCloseTime(arr[59].time, tf) : null);
      const roles: Array<[Bar[], Timeframe, boolean]> = [
        [fut.entry, tfs.entry, !isHtf(tfs.entry)],
        [fut.confirmation, tfs.confirmation, !isHtf(tfs.confirmation)],
        [fut.primary, tfs.primary, !isHtf(tfs.primary)],
      ];
      const m4Starts = roles.filter((r) => r[2]).map((r) => ready(r[0], r[1]));
      const start = m4Starts.some((x) => x === null) ? null : Math.max(...(m4Starts as number[]));
      const m3Starts = roles.map((r) => ready(r[0], r[1]));
      const m3Start = m3Starts.some((x) => x === null) ? null : Math.max(...(m3Starts as number[]));

      if (start === null) {
        if (underlying === "FINNIFTY") {
          finniftyReasons.push(`${profile}: M4 warm-up < 60 bars (fut entry=${fut.entry.length}, confirm=${fut.confirmation.length}, primary=${fut.primary.length})`);
        }
        continue;
      }

      const fmin = await loadMinutes(currentFid);
      const fday = await loadDailyOI(currentFid);
      const expiryAt = Date.parse(`${currentMeta.expiry}T15:30:00+05:30`);
      const featureAtScan = new Map<string, Features>();

      const contextAt = (t: number) => {
        const sm = spotMin.get(underlying) ?? [];
        const k = lastClosedMinute(sm, t);
        const spotAt = k >= 0 && t - (sm[k].time + 60_000) <= 5 * 60_000 ? sm[k].close : null;
        return futuresContextAt({
          t, minutes: fmin, daily: fday, expiryAt, spotAt, segment: currentMeta.segment,
          riskFreeRate: env.market.riskFreeRate, dividendYield: md.stockDividendYield,
          sector: currentMeta.segment === "STOCK" ? sectorReadAt(underlying, t, (p) => spotMin.get(p)) : null,
        });
      };

      const window = { from: start, to: now };
      const common = {
        underlying, segment: currentMeta.segment, profile, lotSize: currentMeta.lotSize, tickSize: currentMeta.tickSize || 0.05,
        radar, configVersion: null, assumedSpreadPercent: bt.assumedSpreadPercent, eventAt, marketDaily, calendar, vixDaily, window, contextAt,
      };

      const byHyb = scanSymbolSets({
        ...common,
        bars: hyb,
        sets,
        onScan: ({ t, set, features, prediction }) => {
          if (set === "FUT-01") {
            totalScans++;
            if (features.oi.daily !== "UNAVAILABLE") oiAvail++;
            if (features.quote.basisOffset !== null) basisAvail++;
            if (features.sector !== null) sectorAvail++;
            recordScanImbalance(imbalance, features, prediction);
          }
          if (prediction.signal !== "NO_TRADE") featureAtScan.set(`${set}:${t}`, features);
        },
      } as Parameters<typeof scanSymbolSets>[0]);

      const bySpot = scanSymbolSets({ ...common, bars: spot, sets } as Parameters<typeof scanSymbolSets>[0]);
      const byFut = m3Start !== null && m3Start <= start ? scanSymbolSets({ ...common, bars: fut, sets } as Parameters<typeof scanSymbolSets>[0]) : null;
      const ctxSpot = seriesContext(spot.entry);

      const execOnContract = (
        model: "M1" | "M2" | "M3" | "M4",
        rec: Recommendation,
        s0: (typeof ALL_STRATEGIES)[number],
        usePointInTimeContract: boolean
      ): V3TradeRecord => {
        const s = rec.scan;
        const dir = s.signal === "BUY" ? 1 : -1;
        const tfMin = TF_MIN[tfs.entry];
        const validMs = sig.entryValidityBars[profile] * tfMin * 60_000;
        const maxMinutes = bt.maxHoldingBars[profile] * tfMin;
        const feat = featureAtScan.get(`${s0.id}:${s.t}`);
        const sector = sectorOf(underlying) ?? "";

        const sel = usePointInTimeContract
          ? selectContractAtTime(candidates, s.t, profile, bt.assumedSpreadPercent)
          : { status: "SELECTED" as const, selected: candidates[0] ?? null, selectedMonth: currentMeta.contractMonth, reason: "Current contract", daysToExpiry: null, volumeAtSignal: null, oiAtSignal: null, spreadPctEstimate: bt.assumedSpreadPercent, evaluatedContracts: [] };

        const baseRecord: V3TradeRecord = {
          id: `${model}-${profile}-${s0.id}-${underlying}-${s.t}`,
          model, profile, strategyId: s0.id, strategyName: s0.name, side: s.signal as Side,
          symbol: underlying, segment: currentMeta.segment, sector,
          contractKey: sel.selected?.meta.instrumentKey ?? currentMeta.instrumentKey,
          contractSymbol: sel.selected?.meta.tradingSymbol ?? currentMeta.tradingSymbol,
          contractMonth: sel.selectedMonth ?? currentMeta.contractMonth,
          contractExpiry: sel.selected?.meta.expiry ?? currentMeta.expiry,
          lotSize: sel.selected?.meta.lotSize ?? currentMeta.lotSize,
          lots: 1, signalTime: s.t, entryTime: null, exitTime: null, entryPrice: null, exitPrice: null,
          stopLoss: s.stop!, target1: s.targets[0], target2: s.targets[1], target3: s.targets[2],
          lifecycle: "INSUFFICIENT_DATA", exitReason: sel.reason,
          realisedPnl: 0, unrealisedPnl: 0,
          costs: { grossPnl: 0, brokerage: 0, stt: 0, gst: 0, exchangeCharges: 0, stampDuty: 0, sebiCharges: 0, bidAskSpreadCost: 0, slippageCost: 0, totalCharges: 0, netPnl: 0 },
          rMultiple: null, mfeR: 0, maeR: 0, givebackR: null, holdingBars: 0,
          confidence: s.confidence, regime: s.regime, basisAtSignal: null, spreadPct: sel.spreadPctEstimate,
          quality: feat ? extractQualityFactors(feat, s.signal as Side, sel.spreadPctEstimate, null, null) : {
            trendAlignment: null, oiStrength: null, entryQuality: null, marketStructure: null, volatility: null, liquidity: null, historicalExpectancy: null, sectorAlignment: null, transactionCostImpact: null,
          },
        };

        if (sel.status === "INSUFFICIENT_DATA" || !sel.selected) {
          return baseRecord;
        }

        const fb = sel.selected.minuteBars;
        const k = lastClosedMinute(fb, s.t);
        if (k < 0 || s.t - (fb[k].time + 60_000) > 30 * 60_000) {
          return { ...baseRecord, lifecycle: "INSUFFICIENT_DATA", exitReason: "No contract bar at signal time" };
        }

        const basis = fb[k].close - s.price;
        const lo = s.entryMin! + basis;
        const hi = (s.entryMax ?? s.entryMin!) + basis;
        const stop = s.stop! + basis;
        const t1 = s.targets[0] + basis;
        const t2 = s.targets[1] + basis;
        const t3 = s.targets[2] + basis;

        let f = -1;
        let lastCheckedIdx = k;
        for (let j = k + 1; j < fb.length && fb[j].time < s.t + validMs; j++) {
          lastCheckedIdx = j;
          if (fb[j].low <= hi && fb[j].high >= lo) {
            f = j;
            break;
          }
        }
        if (f < 0) {
          const expired = lastCheckedIdx > k && fb[lastCheckedIdx].time >= s.t + validMs;
          return {
            ...baseRecord, basisAtSignal: basis, stopLoss: stop, target1: t1, target2: t2, target3: t3,
            lifecycle: expired ? "EXPIRED" : "UNTRIGGERED",
            exitReason: expired ? "Entry window expired without fill" : "No fill before dataset end",
          };
        }

        const b0 = fb[f];
        const rawEntry = b0.open >= lo && b0.open <= hi ? b0.open : dir === 1 ? (b0.open > hi ? hi : lo) : (b0.open < lo ? lo : hi);
        if (!(dir * (rawEntry - stop) > 0)) {
          return {
            ...baseRecord, basisAtSignal: basis, stopLoss: stop, target1: t1, target2: t2, target3: t3,
            lifecycle: "INVALIDATED", exitReason: "Invalidated: fill beyond stop-loss",
          };
        }

        const risk = Math.abs(rawEntry - stop);
        let exit: { price: number; reason: string; j: number } | null = null;
        let mfe = 0;
        let mae = 0;

        for (let j = f; j < fb.length && !exit; j++) {
          const b = fb[j];
          if (j > f && dir * (b.open - stop) <= 0) { exit = { price: b.open, reason: "STOP", j }; break; }
          mfe = Math.max(mfe, (dir * ((dir === 1 ? b.high : b.low) - rawEntry)) / risk);
          mae = Math.max(mae, (-dir * ((dir === 1 ? b.low : b.high) - rawEntry)) / risk);
          const sh = dir === 1 ? b.low <= stop : b.high >= stop;
          const th = dir === 1 ? b.high >= t2 : b.low <= t2;
          if (sh) { exit = { price: stop, reason: "STOP", j }; break; }
          if (th) { exit = { price: t2, reason: "TARGET", j }; break; }
          const lastOfDay = j + 1 >= fb.length || istDate(fb[j + 1].time) !== istDate(b.time);
          if (profile === "INTRADAY" && lastOfDay && (j + 1 < fb.length || istDate(b.time) !== istDate(now))) {
            exit = { price: b.close, reason: "SESSION_END", j };
            break;
          }
          if (j - f + 1 >= maxMinutes) { exit = { price: b.close, reason: "TIME", j }; break; }
        }

        const last = fb[fb.length - 1];
        const isCompleted = exit !== null;
        const rawExit = isCompleted ? exit!.price : last.close;
        const qty = baseRecord.lotSize;
        const spreadPct = sel.spreadPctEstimate ?? bt.assumedSpreadPercent;
        const { entryFill, exitFill, breakdown } = computeDetailedCosts(s.signal as "BUY" | "SELL", rawEntry, rawExit, qty, radar.charges, 2, spreadPct);
        const initRiskRupees = Math.abs(entryFill - stop) * qty;
        const rMult = initRiskRupees > 0 ? Math.round((breakdown.netPnl / initRiskRupees) * 1000) / 1000 : null;

        if (model === "M4" && feat) {
          exitCohort.push({
            id: baseRecord.id, symbol: underlying, profile, side: s.signal as Side, lotSize: baseRecord.lotSize, lots: 1,
            fillIndex: f, rawEntry, stopLoss: stop, target1: t1, target2: t2, target3: t3,
            atr: feat.entry.atr ?? risk, maxHoldingBars: maxMinutes, spreadPct, bars: fb,
          });
        }

        return {
          ...baseRecord,
          entryTime: b0.time,
          exitTime: isCompleted ? fb[exit!.j].time : null,
          entryPrice: entryFill,
          exitPrice: isCompleted ? exitFill : null,
          stopLoss: stop, target1: t1, target2: t2, target3: t3,
          lifecycle: isCompleted ? "COMPLETED" : "OPEN",
          exitReason: isCompleted ? exit!.reason : "OPEN_POSITION",
          realisedPnl: isCompleted ? breakdown.netPnl : 0,
          unrealisedPnl: isCompleted ? 0 : breakdown.netPnl,
          costs: breakdown,
          rMultiple: isCompleted ? rMult : null,
          mfeR: Math.round(mfe * 1000) / 1000,
          maeR: Math.round(mae * 1000) / 1000,
          givebackR: isCompleted && rMult !== null ? Math.round(Math.max(0, mfe - rMult) * 1000) / 1000 : null,
          holdingBars: (isCompleted ? exit!.j : fb.length - 1) - f + 1,
          basisAtSignal: basis,
          quality: feat
            ? extractQualityFactors(feat, s.signal as Side, spreadPct, null, initRiskRupees > 0 ? Math.round((breakdown.totalCharges / initRiskRupees) * 1000) / 1000 : null)
            : baseRecord.quality,
        };
      };

      for (const s0 of ALL_STRATEGIES) {
        // M1 & M2
        for (const rec of toRecommendations(bySpot[s0.id] ?? []).recommendations) {
          const s = rec.scan;
          if (s.t < start || (s.signal !== "BUY" && s.signal !== "SELL") || s.stop === null || s.entryMin === null || s.targets.length < 3) continue;
          const sim1 = simulate(rec, ctxSpot, currentMeta.lotSize, profile, S0, { radar, maxHoldingBars: bt.maxHoldingBars[profile], exitAtTarget: bt.exitAtTarget });
          if (sim1.trade) {
            const t1 = sim1.trade;
            const comp = t1.exitReason !== "END_OF_DATA";
            m1Trades.push({
              id: `M1-${profile}-${s0.id}-${underlying}-${s.t}`, model: "M1", profile, strategyId: s0.id, strategyName: s0.name, side: s.signal as Side,
              symbol: underlying, segment: currentMeta.segment, sector: sectorOf(underlying) ?? "",
              contractKey: currentMeta.instrumentKey, contractSymbol: currentMeta.tradingSymbol, contractMonth: currentMeta.contractMonth, contractExpiry: currentMeta.expiry,
              lotSize: currentMeta.lotSize, lots: 1, signalTime: s.t, entryTime: t1.entryTime, exitTime: comp ? t1.exitTime : null,
              entryPrice: t1.entryPrice, exitPrice: comp ? t1.exitPrice : null, stopLoss: t1.stop, target1: s.targets[0], target2: s.targets[1], target3: s.targets[2],
              lifecycle: comp ? "COMPLETED" : "OPEN", exitReason: t1.exitReason,
              realisedPnl: comp ? t1.netPnl : 0, unrealisedPnl: comp ? 0 : t1.netPnl,
              costs: { grossPnl: t1.grossPnl, brokerage: 40, stt: 0, gst: 0, exchangeCharges: 0, stampDuty: 0, sebiCharges: 0, bidAskSpreadCost: 0, slippageCost: 0, totalCharges: t1.charges, netPnl: t1.netPnl },
              rMultiple: comp ? t1.rMultiple : null, mfeR: t1.mfeR, maeR: t1.maeR, givebackR: comp ? Math.max(0, t1.mfeR - t1.rMultiple) : null,
              holdingBars: t1.holdingBars, confidence: s.confidence, regime: s.regime, basisAtSignal: 0, spreadPct: bt.assumedSpreadPercent,
              quality: { trendAlignment: null, oiStrength: null, entryQuality: null, marketStructure: null, volatility: null, liquidity: null, historicalExpectancy: null, sectorAlignment: null, transactionCostImpact: null },
            });
          }
          m2Trades.push(execOnContract("M2", rec, s0, false));
        }
        // M3
        for (const rec of byFut ? toRecommendations(byFut[s0.id] ?? []).recommendations : []) {
          const s = rec.scan;
          if (s.t < start || (s.signal !== "BUY" && s.signal !== "SELL") || s.stop === null || s.entryMin === null || s.targets.length < 3) continue;
          m3Trades.push(execOnContract("M3", rec, s0, false));
        }
        // M4 Hybrid + V3 Point-in-Time Contract Selection
        for (const rec of toRecommendations(byHyb[s0.id] ?? []).recommendations) {
          const s = rec.scan;
          if (s.t < start || (s.signal !== "BUY" && s.signal !== "SELL") || s.stop === null || s.entryMin === null || s.targets.length < 3) continue;
          v3Trades.push(execOnContract("M4", rec, s0, true));
        }
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  const forwardShadow = await getForwardShadowSummary(profiles);
  const oiCov = totalScans > 0 ? Math.round((oiAvail / totalScans) * 1000) / 10 : 0;
  const basisCov = totalScans > 0 ? Math.round((basisAvail / totalScans) * 1000) / 10 : 0;
  const sectorCov = totalScans > 0 ? Math.round((sectorAvail / totalScans) * 1000) / 10 : 0;
  const minCov = Math.min(oiCov, basisCov);

  // Report A — Strategy Performance (Completed vs Open strictly separated)
  const reportA: Array<Record<string, unknown>> = [];
  for (const profile of profiles) {
    for (const s0 of ALL_STRATEGIES) {
      for (const side of s0.sides) {
        const cohort = v3Trades.filter((t) => t.profile === profile && t.strategyId === s0.id && t.side === side);
        if (cohort.length === 0 && !PRIORITY_COHORTS.has(`${s0.id}:${profile}:${side}`)) continue;
        const fwd = forwardShadow.byStrategy.find((f) => f.strategyId === s0.id && f.profile === profile)?.completed ?? 0;
        const sum = summarizeCohort(cohort, fwd, minCov);
        reportA.push({
          strategy: `${s0.id} ${s0.name}`,
          style: profile,
          side,
          priority: PRIORITY_COHORTS.has(`${s0.id}:${profile}:${side}`) ? "RESEARCH_PRIORITY" : "BASELINE",
          closedTrades: sum.completedTrades,
          openTrades: sum.openTrades,
          expired: sum.expiredOpportunities,
          untriggered: sum.untriggeredOpportunities,
          invalidated: sum.invalidatedOpportunities,
          realisedPnl: sum.realisedPnl,
          unrealisedPnl: sum.unrealisedPnl,
          pf: sum.profitFactor,
          avgNetR: sum.avgNetR,
          winRatePct: sum.winRatePct,
          wfWindowsPct: sum.profitableWindowsPct,
          verdict: sum.verdict,
          reasons: sum.reasons.join("; "),
        });
      }
    }
  }

  // Report B — Portfolio Performance across P01..P07 and PORT-01..PORT-08
  const reportB_capitals = PORTFOLIO_CAPITALS.map((cap) =>
    simulatePortfolioV3(v3Trades, cap.capital, cap.id, cap.label, "PORT-01", "TECH_SCORE")
  );
  const combos: Array<{ id: PortfolioStrategyId; rank: RankingMethodId }> = [
    { id: "PORT-01", rank: "TECH_SCORE" },
    { id: "PORT-02", rank: "TECH_SCORE" },
    { id: "PORT-03", rank: "TECH_SCORE" },
    { id: "PORT-04", rank: "TECH_SCORE" },
    { id: "PORT-05", rank: "TECH_SCORE" },
    { id: "PORT-06", rank: "TECH_SCORE" },
    { id: "PORT-07", rank: "HISTORICAL_EXPECTANCY" },
    { id: "PORT-08", rank: "TECH_SCORE" },
  ];
  const reportB_combos = combos.flatMap((c) => {
    const sub = filterCohortForPortfolioStrategy(v3Trades, c.id);
    if (c.id === "PORT-06") {
      return (["BUY", "SELL"] as const).map((side) => ({
        cohort: `${c.id} (${side})`,
        ...simulatePortfolioV3(sub.filter((t) => t.side === side), 2_500_000, "P05", "₹25 lakh", c.id, c.rank),
      }));
    }
    return [{ cohort: c.id, ...simulatePortfolioV3(sub, 2_500_000, "P05", "₹25 lakh", c.id, c.rank) }];
  });

  // Report C — Loss Investigation
  const lossMap = new Map<string, { strategy: string; reason: string; trades: number; totalLoss: number }>();
  for (const t of v3Trades.filter((x) => x.lifecycle === "COMPLETED" && x.realisedPnl < 0)) {
    const reason =
      t.costs.grossPnl > 0 && t.realisedPnl < 0
        ? "Eaten by charges/slippage"
        : t.mfeR >= 1.0
          ? "Reached >=1R then reversed to stop"
          : t.exitReason === "STOP"
            ? "Immediate stop-out (mae >= 1R)"
            : `Time/Session exit (${t.exitReason})`;
    const key = `${t.strategyId}:${reason}`;
    if (!lossMap.has(key)) lossMap.set(key, { strategy: `${t.strategyId} ${t.strategyName}`, reason, trades: 0, totalLoss: 0 });
    const entry = lossMap.get(key)!;
    entry.trades++;
    entry.totalLoss += t.realisedPnl;
  }
  const reportC = [...lossMap.values()].sort((a, b) => a.totalLoss - b.totalLoss).map((x) => ({
    ...x,
    totalLoss: Math.round(x.totalLoss),
    proposedResearch:
      x.reason.includes("1R") ? "Test EXIT-04 (ATR trailing) / EXIT-05 (breakeven at 1R)"
      : x.reason.includes("charges") ? "Test COST-05 / COST-06 turnover filters"
      : x.reason.includes("Immediate") ? "Investigate entry quality & confirmation delay"
      : "Test EXIT-06 time stop / EXIT-07 EMA21 invalidation",
  }));

  // Report D — Version Comparison (M1, M2, M3, M4/V3)
  const modelVersionRow = (name: string, list: V3TradeRecord[]) => {
    const s = summarizeCohort(list, forwardShadow.completedOutcomes, minCov);
    const port = simulatePortfolioV3(list, 2_500_000, "P05", "₹25 lakh", "PORT-01", "TECH_SCORE");
    return {
      model: name,
      completedTrades: s.completedTrades,
      openTrades: s.openTrades,
      netPnl: s.realisedPnl,
      profitFactor: s.profitFactor,
      netExpectancy: s.netExpectancy,
      drawdown: s.maxDrawdown,
      tradingCosts: s.totalCharges,
      portfolioReturnPct: port.returnPct,
      validatedStrategies: reportA.filter((r) => r.verdict === "CANDIDATE_FOR_ADMIN_APPROVAL").length,
    };
  };
  const reportD = [
    modelVersionRow("M1 (Spot/Spot)", m1Trades),
    modelVersionRow("M2 (Spot/Futures)", m2Trades),
    modelVersionRow("M3 (Futures/Futures)", m3Trades),
    modelVersionRow("M4 / V3 Research (Hybrid + PIT Contract)", v3Trades),
  ];

  const qualityPredictiveness = evaluateQualityFactorPredictiveness(v3Trades.filter((t) => t.lifecycle === "COMPLETED"));
  const costScenarios = evaluateCostScenarios(v3Trades.filter((t) => t.lifecycle === "COMPLETED"), radar.charges);
  const exitModels = evaluateExitModels(exitCohort, radar.charges, 2);

  const summary = {
    generatedAt: new Date(now).toISOString(),
    outDir,
    dataCompleteness: {
      totalEvaluatedScans: totalScans,
      historicalOiPct: oiCov,
      historicalBasisPct: basisCov,
      historicalSectorPct: sectorCov,
      finniftyInvestigation: finniftyReasons,
    },
    imbalance,
    qualityPredictiveness,
    costScenarios,
    exitModels,
    forwardShadow,
    reportA,
    reportB_capitals,
    reportB_combos,
    reportC,
    reportD,
  };

  const writeCsv = (name: string, rows: Array<Record<string, unknown>>) => {
    if (!rows.length) return;
    const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    const esc = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "string" ? `"${v.replace(/"/g, '""')}"` : String(v));
    writeFileSync(path.join(outDir, name), [keys.join(","), ...rows.map((r) => keys.map((k) => esc(r[k])).join(","))].join("\n") + "\n");
  };

  writeCsv("Report_A_Strategy_Performance.csv", reportA);
  writeCsv("Report_B_Portfolio_Capitals.csv", reportB_capitals as unknown as Array<Record<string, unknown>>);
  writeCsv("Report_B_Portfolio_Combinations.csv", reportB_combos as unknown as Array<Record<string, unknown>>);
  writeCsv("Report_C_Loss_Investigation.csv", reportC as unknown as Array<Record<string, unknown>>);
  writeCsv("Report_D_Version_Comparison.csv", reportD as unknown as Array<Record<string, unknown>>);
  writeCsv("V3_Cost_Scenarios.csv", costScenarios as unknown as Array<Record<string, unknown>>);
  writeCsv("V3_Exit_Models.csv", exitModels as unknown as Array<Record<string, unknown>>);
  writeCsv("V3_Quality_Predictiveness.csv", qualityPredictiveness as unknown as Array<Record<string, unknown>>);
  writeFileSync(path.join(outDir, "v3-summary.json"), JSON.stringify(summary, null, 2));

  return summary;
}
