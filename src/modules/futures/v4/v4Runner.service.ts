import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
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
import { toRecommendations } from "../replay/simulate.js";
import { futuresContextAt, lastClosedMinute, sectorReadAt } from "../replay/historicalContext.js";
import { ALL_STRATEGIES } from "../strategies/catalog.js";
import { sectorOf } from "../../../services/sector.service.js";
import { selectContractAtTime, type ContractCandidateData } from "../v3/contractSelection.js";
import { PORTFOLIO_CAPITALS, DEFAULT_PORTFOLIO_CONSTRAINTS } from "../v3/portfolioEngine.js";
import { getForwardShadowSummary } from "../v3/forwardShadow.service.js";
import type { CandleOI } from "../v3/types_internal.js";
import {
  summarizeCanonicalLedger,
  verifyLedgerAccounting,
} from "./canonicalLedger.js";
import {
  simulateSingleExitV4,
  verifyAtrTrailingCohort,
  type SignalCohortItemV4,
} from "./exitEngineV4.js";
import {
  BREAKOUT_STRATEGIES,
  classifyBreakoutOutcome,
  distanceFromEma21Atr,
  resolveBreakoutEntry,
  summarizeBreakoutClassifications,
} from "./breakoutResearch.js";
import {
  V4_FROZEN_CONFIG,
  type CanonicalTradeRecord,
  type EntryModelV4Id,
  type ExitModelV4Id,
  type ExperimentV4Id,
  type StressTestV4Id,
} from "./types.js";

const DAY = 86_400_000;
const IST = 19_800_000;
const TF_MIN: Record<string, number> = { "15minute": 15, "1hour": 60, "4hour": 240 };
const istDate = (t: number) => new Date(t + IST).toISOString().slice(0, 10);

function isoWeekKey(t: number): string {
  const d = new Date(t + IST);
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d.getTime() - yearStart.getTime()) / DAY) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

/** Portfolio simulator on canonical V4 trades using strict live restrictions. */
function simulatePortfolioV4(trades: CanonicalTradeRecord[], startingCapital: number) {
  const c = V4_FROZEN_CONFIG.portfolioConstraints;
  const completed = trades
    .filter((t) => t.lifecycle === "COMPLETED" && t.entryTime !== null && t.exitTime !== null)
    .sort((a, b) => (a.entryTime! - b.entryTime!) || b.confidence - a.confidence);

  let equity = startingCapital;
  let peak = startingCapital;
  let maxDd = 0;
  let wins = 0;
  let losses = 0;
  let winNet = 0;
  let lossNet = 0;
  let taken = 0;
  let insuffCap = 0;

  const openPos: CanonicalTradeRecord[] = [];
  const dailyPnl = new Map<string, number>();
  const weeklyPnl = new Map<string, number>();

  const settle = (t: number) => {
    for (let i = openPos.length - 1; i >= 0; i--) {
      const p = openPos[i];
      if (p.exitTime! <= t) {
        openPos.splice(i, 1);
        equity += p.realisedPnl;
        if (p.realisedPnl > 0) { wins++; winNet += p.realisedPnl; }
        else if (p.realisedPnl < 0) { losses++; lossNet += Math.abs(p.realisedPnl); }
        const dk = istDate(p.exitTime!);
        const wk = isoWeekKey(p.exitTime!);
        dailyPnl.set(dk, (dailyPnl.get(dk) ?? 0) + p.realisedPnl);
        weeklyPnl.set(wk, (weeklyPnl.get(wk) ?? 0) + p.realisedPnl);
        peak = Math.max(peak, equity);
        maxDd = Math.max(maxDd, peak - equity);
      }
    }
  };

  for (const cand of completed) {
    const t = cand.entryTime!;
    settle(t);
    if ((dailyPnl.get(istDate(t)) ?? 0) <= -(equity * c.dailyLossLimitPct) / 100) continue;
    if ((weeklyPnl.get(isoWeekKey(t)) ?? 0) <= -(equity * c.weeklyLossLimitPct) / 100) continue;
    if (openPos.length >= c.maxOpenPositions) continue;
    if (openPos.some((p) => p.symbol === cand.symbol)) continue;
    if (cand.sector && openPos.some((p) => p.sector === cand.sector && p.side === cand.side)) continue;

    const riskBudget = (equity * c.riskPerTradePct) / 100;
    const oneLotRisk = Math.abs(cand.accounting.entryFillPrice - cand.initialStopLoss) * cand.lotSize;
    if (oneLotRisk > riskBudget) { insuffCap++; continue; }

    const candMargin = (cand.accounting.entryFillPrice * cand.lotSize * c.estimatedMarginPctOfNotional) / 100;
    const usedMargin = openPos.reduce((s, p) => s + (p.accounting.entryFillPrice * p.lotSize * c.estimatedMarginPctOfNotional) / 100, 0);
    if (usedMargin + candMargin > (equity * c.maxMarginUtilizationPct) / 100) continue;

    openPos.push(cand);
    taken++;
  }
  settle(Number.MAX_SAFE_INTEGER);

  const netPnl = Math.round(equity - startingCapital);
  return {
    taken,
    rejected: completed.length - taken,
    insuffCap,
    netPnl,
    returnPct: Math.round(((equity - startingCapital) / startingCapital) * 10_000) / 100,
    maxDrawdown: Math.round(maxDd),
    drawdownPct: Math.round((maxDd / startingCapital) * 10_000) / 100,
    profitFactor: lossNet > 0 ? Math.round((winNet / lossNet) * 100) / 100 : null,
  };
}

function validateTradesV4(trades: CanonicalTradeRecord[], forwardTrades: number, dataCoveragePct: number) {
  const s = summarizeCanonicalLedger(trades);
  const std = V4_FROZEN_CONFIG.validationStandards;
  const completed = trades.filter((t) => t.lifecycle === "COMPLETED");
  let wfPct: number | null = null;
  if (completed.length >= 2) {
    const times = completed.map((t) => t.entryTime ?? t.signalTime);
    const minT = Math.min(...times);
    const maxT = Math.max(...times);
    const width = Math.max(1, (maxT - minT) / std.walkForwardWindows);
    let tw = 0;
    let pw = 0;
    for (let k = 0; k < std.walkForwardWindows; k++) {
      const f = minT + k * width;
      const to = f + width;
      const w = completed.filter((t) => {
        const et = t.entryTime ?? t.signalTime;
        return et >= f && (k === std.walkForwardWindows - 1 ? et <= to : et < to);
      });
      if (w.length > 0) {
        tw++;
        if (w.reduce((acc, x) => acc + x.realisedPnl, 0) > 0) pw++;
      }
    }
    wfPct = tw > 0 ? Math.round((pw / tw) * 1000) / 10 : null;
  }
  const ddPct = (s.maxDrawdown / std.referenceCapital) * 100;
  let verdict: "CANDIDATE_FOR_ADMIN_APPROVAL" | "FAILED" | "INSUFFICIENT_DATA" = "FAILED";
  const reasons: string[] = [];
  if (s.completed < std.minCompletedTrades) {
    verdict = "INSUFFICIENT_DATA";
    reasons.push(`${s.completed} < ${std.minCompletedTrades} trades`);
  } else {
    if ((s.profitFactor ?? 0) < std.minProfitFactor) reasons.push(`PF ${s.profitFactor ?? "n/a"} < ${std.minProfitFactor}`);
    if ((s.netExpectancy ?? -1) <= std.minNetExpectancy) reasons.push(`NetExp ₹${s.netExpectancy} <= 0`);
    if ((s.avgNetR ?? -1) <= std.minAvgNetR) reasons.push(`AvgR ${s.avgNetR} <= 0`);
    if ((wfPct ?? 0) < std.minProfitableWindowsPct) reasons.push(`WF ${wfPct ?? 0}% < ${std.minProfitableWindowsPct}%`);
    if (ddPct > std.maxDrawdownPct) reasons.push(`DD ${ddPct.toFixed(1)}% > ${std.maxDrawdownPct}%`);
    if (dataCoveragePct < std.minDataCoveragePct) reasons.push(`Cov ${dataCoveragePct.toFixed(1)}% < ${std.minDataCoveragePct}%`);
    if (forwardTrades < std.minForwardTrades) reasons.push(`Fwd ${forwardTrades} < ${std.minForwardTrades}`);
    if (reasons.length === 0) verdict = "CANDIDATE_FOR_ADMIN_APPROVAL";
  }
  return { ...s, wfPct, ddPct: Math.round(ddPct * 10) / 10, verdict, reasons };
}

export async function runV4Validation(opts?: { profiles?: Profile[]; outDir?: string }) {
  const now = Date.now();
  const radar = radarConfigSchema.parse({});
  const sig = signalsConfigSchema.parse({});
  const bt = backtestConfigSchema.parse({});
  const md = marketDataConfigSchema.parse({});
  const profiles: Profile[] = opts?.profiles ?? ["INTRADAY", "SWING", "POSITIONAL"];
  const outDir = opts?.outDir ?? path.resolve("storage", "futures-v4", new Date(now).toISOString().replace(/[:.]/g, "-"));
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
    if (!cache.has(ck)) cache.set(ck, closedBars(toBars(await repo.findCandles(id, key, new Date(now - 1900 * DAY), new Date(now)), hasVolume), key as Timeframe, now));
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
    const out = rows.map((r) => ({ time: r.timestamp.getTime(), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume), oi: r.openInterest === null ? null : Number(r.openInterest) })).filter((b) => b.time + 60_000 <= now);
    minCache.set(id, out);
    return out;
  };

  const dayOICache = new Map<string, CandleOI[]>();
  const loadDailyOI = async (id: string): Promise<CandleOI[]> => {
    if (dayOICache.has(id)) return dayOICache.get(id)!;
    const rows = await prisma.candle.findMany({ where: { instrumentId: id, interval: "day" }, orderBy: { timestamp: "asc" }, select: { timestamp: true, open: true, high: true, low: true, close: true, volume: true, openInterest: true } });
    const out = rows.map((r) => ({ time: r.timestamp.getTime(), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume), oi: r.openInterest === null ? null : Number(r.openInterest) })).filter((b) => istDate(b.time) < istDate(now));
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
  const calendar = (await prisma.marketEvent.findMany({ where: { riskLevel: { in: ["HIGH", "MEDIUM"] } }, select: { startDate: true, name: true, marketsAffected: true } })).map((e) => ({ t: e.startDate.getTime(), name: e.name, markets: e.marketsAffected })).sort((a, b) => a.t - b.t);
  const vixId = (await repo.findIdsByKeys(["NSE_INDEX|India VIX"]))[0]?.id;
  const vixDaily = vixId ? await load(vixId, "day", false) : [];

  const spotMin = new Map<string, CandleOI[]>();
  for (const [u, cs] of byUnderlying) {
    const sid = spotIds.get(cs[0].spotInstrumentKey!);
    if (sid) spotMin.set(u, await loadMinutes(sid));
  }

  const cohort: SignalCohortItemV4[] = [];
  const untriggeredSignals: Array<{ symbol: string; profile: Profile; strategyId: string; side: Side; reason: string }> = [];
  const unionSignalSides = { BUY: 0, SELL: 0 };
  const breakoutEntryStats: Record<EntryModelV4Id, { executed: number; missed: number; trades: CanonicalTradeRecord[] }> = {
    "ENTRY-01": { executed: 0, missed: 0, trades: [] },
    "ENTRY-02": { executed: 0, missed: 0, trades: [] },
    "ENTRY-03": { executed: 0, missed: 0, trades: [] },
    "ENTRY-04": { executed: 0, missed: 0, trades: [] },
    "ENTRY-05": { executed: 0, missed: 0, trades: [] },
    "ENTRY-06": { executed: 0, missed: 0, trades: [] },
  };

  for (const profile of profiles) {
    const tfs = PROFILE_TIMEFRAMES[profile];
    const sets = ALL_STRATEGIES.map((s) => ({ key: s.id, enabled: [s.id], keep: (x: ReplayScan) => x.classStatus === "READY" }));

    for (const [underlying, uContracts] of byUnderlying) {
      const currentMeta = uContracts.find((c) => c.contractMonth === "CURRENT") ?? uContracts[0];
      const sid = spotIds.get(currentMeta.spotInstrumentKey!);
      const currentFid = futIds.get(currentMeta.instrumentKey);
      if (!sid || !currentFid) continue;

      const candidates: ContractCandidateData[] = [];
      for (const cm of uContracts) {
        const fid = futIds.get(cm.instrumentKey);
        if (fid) candidates.push({ meta: cm, instrumentId: fid, minuteBars: await loadMinutes(fid), dailyBars: await loadDailyOI(fid) });
      }

      const hasVolume = currentMeta.segment === "STOCK";
      const spot = { entry: await load(sid, tfs.entry, hasVolume), confirmation: await load(sid, tfs.confirmation, hasVolume), primary: await load(sid, tfs.primary, hasVolume), daily: await load(sid, "day", hasVolume) };
      const fut = { entry: await load(currentFid, tfs.entry, true), confirmation: await load(currentFid, tfs.confirmation, true), primary: await load(currentFid, tfs.primary, true), daily: await load(currentFid, "day", true) };
      const isHtf = (tf: Timeframe) => tf === "day" || tf === "week";
      const hyb = { entry: isHtf(tfs.entry) ? spot.entry : fut.entry, confirmation: isHtf(tfs.confirmation) ? spot.confirmation : fut.confirmation, primary: isHtf(tfs.primary) ? spot.primary : fut.primary, daily: spot.daily };

      const ready = (arr: Bar[], tf: Timeframe) => (arr.length >= 60 ? barCloseTime(arr[59].time, tf) : null);
      const m4Starts = [[fut.entry, tfs.entry, !isHtf(tfs.entry)], [fut.confirmation, tfs.confirmation, !isHtf(tfs.confirmation)], [fut.primary, tfs.primary, !isHtf(tfs.primary)]]
        .filter((r) => r[2]).map((r) => ready(r[0] as Bar[], r[1] as Timeframe));
      const start = m4Starts.some((x) => x === null) ? null : Math.max(...(m4Starts as number[]));
      if (start === null) continue;

      const fmin = await loadMinutes(currentFid);
      const fday = await loadDailyOI(currentFid);
      const expiryAt = Date.parse(`${currentMeta.expiry}T15:30:00+05:30`);
      const featureAtScan = new Map<string, Features>();
      const contextAt = (t: number) => {
        const sm = spotMin.get(underlying) ?? [];
        const k = lastClosedMinute(sm, t);
        const spotAt = k >= 0 && t - (sm[k].time + 60_000) <= 5 * 60_000 ? sm[k].close : null;
        return futuresContextAt({ t, minutes: fmin, daily: fday, expiryAt, spotAt, segment: currentMeta.segment, riskFreeRate: env.market.riskFreeRate, dividendYield: md.stockDividendYield, sector: currentMeta.segment === "STOCK" ? sectorReadAt(underlying, t, (p) => spotMin.get(p)) : null });
      };

      const byHyb = scanSymbolSets({
        underlying, segment: currentMeta.segment, profile, lotSize: currentMeta.lotSize, tickSize: currentMeta.tickSize || 0.05,
        radar, configVersion: null, assumedSpreadPercent: bt.assumedSpreadPercent, eventAt, marketDaily, calendar, vixDaily, window: { from: start, to: now }, contextAt,
        bars: hyb, sets,
        onScan: ({ t, set, features, prediction }) => {
          if (prediction.signal !== "NO_TRADE") featureAtScan.set(`${set}:${t}`, features);
        },
      } as Parameters<typeof scanSymbolSets>[0]);

      const tfMin = TF_MIN[tfs.entry];
      const validMs = sig.entryValidityBars[profile] * tfMin * 60_000;
      const maxMinutes = bt.maxHoldingBars[profile] * tfMin;

      for (const s0 of ALL_STRATEGIES) {
        for (const rec of toRecommendations(byHyb[s0.id] ?? []).recommendations) {
          const s = rec.scan;
          if (s.t < start || (s.signal !== "BUY" && s.signal !== "SELL") || s.stop === null || s.entryMin === null || s.targets.length < 3) continue;
          unionSignalSides[s.signal]++;

          const sel = selectContractAtTime(candidates, s.t, profile, bt.assumedSpreadPercent);
          if (sel.status === "INSUFFICIENT_DATA" || !sel.selected) {
            untriggeredSignals.push({ symbol: underlying, profile, strategyId: s0.id, side: s.signal, reason: sel.reason });
            continue;
          }

          const fb = sel.selected.minuteBars;
          const k = lastClosedMinute(fb, s.t);
          if (k < 0 || s.t - (fb[k].time + 60_000) > 30 * 60_000) {
            untriggeredSignals.push({ symbol: underlying, profile, strategyId: s0.id, side: s.signal, reason: "No contract bar at signal" });
            continue;
          }

          const basis = fb[k].close - s.price;
          const lo = s.entryMin + basis;
          const hi = (s.entryMax ?? s.entryMin) + basis;
          const stop = s.stop + basis;
          const t1 = s.targets[0] + basis;
          const t2 = s.targets[1] + basis;
          const t3 = s.targets[2] + basis;
          const feat = featureAtScan.get(`${s0.id}:${s.t}`);
          const atrVal = feat?.entry.atr ?? Math.abs(lo - stop);
          const emaDist = distanceFromEma21Atr(feat);

          // Precompute 1m EMA21 for EXIT-07
          const ema21: number[] = [];
          const mult = 2 / 22;
          for (let i = 0; i < fb.length; i++) {
            ema21.push(i === 0 ? fb[0].close : fb[i].close * mult + ema21[i - 1] * (1 - mult));
          }

          // Standard ENTRY-01 fill for cohort
          const e1 = resolveBreakoutEntry("ENTRY-01", fb, k, s.t, validMs, s.signal, lo, hi, atrVal);
          if (e1.fillIndex === null || e1.rawEntry === null) {
            untriggeredSignals.push({ symbol: underlying, profile, strategyId: s0.id, side: s.signal, reason: e1.missedReason ?? "Unfilled" });
          } else {
            const dir = s.signal === "BUY" ? 1 : -1;
            if (dir * (e1.rawEntry - stop) > 0) {
              cohort.push({
                id: `${profile}-${s0.id}-${underlying}-${s.t}`,
                entryModel: "ENTRY-01", profile, strategyId: s0.id, strategyName: s0.name, side: s.signal,
                symbol: underlying, segment: currentMeta.segment, sector: sectorOf(underlying) ?? "",
                contractKey: sel.selected.meta.instrumentKey, contractSymbol: sel.selected.meta.tradingSymbol,
                contractMonth: sel.selectedMonth!, contractExpiry: sel.selected.meta.expiry, lotSize: sel.selected.meta.lotSize,
                signalTime: s.t, fillIndex: e1.fillIndex, rawEntry: e1.rawEntry, initialStopLoss: stop,
                target1: t1, target2: t2, target3: t3, structureTarget: null,
                atr: atrVal, baselineAtr: atrVal, maxHoldingBars: maxMinutes,
                spreadPct: sel.spreadPctEstimate ?? bt.assumedSpreadPercent, slippageBps: V4_FROZEN_CONFIG.baselineSlippageBps,
                confidence: s.confidence, regime: s.regime, volatilityRegime: s.volatilityRegime,
                rvol: feat?.entry.rvol ?? null, oiAvailable: (feat?.oi.daily ?? "UNAVAILABLE") !== "UNAVAILABLE",
                breakoutClass: BREAKOUT_STRATEGIES.has(s0.id)
                  ? classifyBreakoutOutcome(0, 0, 0, "OPEN", emaDist, feat?.entry.rvol ?? null, (feat?.oi.daily ?? "UNAVAILABLE") !== "UNAVAILABLE")
                  : null,
                bars: fb, ema21Series: ema21,
              });
            }
          }

          // ENTRY-01..ENTRY-06 comparison on Breakout Strategies
          if (BREAKOUT_STRATEGIES.has(s0.id)) {
            for (const em of ["ENTRY-01", "ENTRY-02", "ENTRY-03", "ENTRY-04", "ENTRY-05", "ENTRY-06"] as EntryModelV4Id[]) {
              const res = resolveBreakoutEntry(em, fb, k, s.t, validMs, s.signal, lo, hi, atrVal);
              if (res.fillIndex === null || res.rawEntry === null || (s.signal === "BUY" ? res.rawEntry <= stop : res.rawEntry >= stop)) {
                breakoutEntryStats[em].missed++;
                continue;
              }
              const item: SignalCohortItemV4 = {
                id: `${em}-${profile}-${s0.id}-${underlying}-${s.t}`,
                entryModel: em, profile, strategyId: s0.id, strategyName: s0.name, side: s.signal,
                symbol: underlying, segment: currentMeta.segment, sector: sectorOf(underlying) ?? "",
                contractKey: sel.selected.meta.instrumentKey, contractSymbol: sel.selected.meta.tradingSymbol,
                contractMonth: sel.selectedMonth!, contractExpiry: sel.selected.meta.expiry, lotSize: sel.selected.meta.lotSize,
                signalTime: s.t, fillIndex: res.fillIndex, rawEntry: res.rawEntry, initialStopLoss: stop,
                target1: t1, target2: t2, target3: t3, structureTarget: null,
                atr: atrVal, baselineAtr: atrVal, maxHoldingBars: maxMinutes,
                spreadPct: sel.spreadPctEstimate ?? bt.assumedSpreadPercent, slippageBps: V4_FROZEN_CONFIG.baselineSlippageBps,
                confidence: s.confidence, regime: s.regime, volatilityRegime: s.volatilityRegime,
                rvol: feat?.entry.rvol ?? null, oiAvailable: (feat?.oi.daily ?? "UNAVAILABLE") !== "UNAVAILABLE",
                breakoutClass: null, bars: fb, ema21Series: ema21,
              };
              const sim = simulateSingleExitV4(item, "EXIT-04", radar.charges, now).trade;
              breakoutEntryStats[em].executed++;
              breakoutEntryStats[em].trades.push(sim);
            }
          }
        }
      }
      await new Promise<void>((r) => setImmediate(r));
    }
  }

  const forwardShadow = await getForwardShadowSummary(profiles);

  // V4.2: Run EXIT-01..EXIT-10 on identical cohort + verify ATR trailing
  const exitModels: ExitModelV4Id[] = ["EXIT-01", "EXIT-02", "EXIT-03", "EXIT-04", "EXIT-05", "EXIT-06", "EXIT-07", "EXIT-08", "EXIT-09", "EXIT-10"];
  const tradesByExit = new Map<ExitModelV4Id, CanonicalTradeRecord[]>();
  const reportA_exits: Array<Record<string, unknown>> = [];

  for (const em of exitModels) {
    const list = cohort.map((item) => {
      const { trade } = simulateSingleExitV4(item, em, radar.charges, now);
      if (BREAKOUT_STRATEGIES.has(trade.strategyId)) {
        trade.breakoutClass = classifyBreakoutOutcome(trade.mfeR, trade.maeR, trade.realisedPnl, trade.exitReason, null, trade.rvol, trade.oiAvailable);
      }
      return trade;
    });
    tradesByExit.set(em, list);
    const val = validateTradesV4(list, forwardShadow.completedOutcomes, 100);
    reportA_exits.push({
      exitModel: em,
      completed: val.completed,
      open: val.open,
      netPnl: val.realisedNetPnl,
      unrealisedPnl: val.unrealisedNetPnl,
      pf: val.profitFactor,
      avgR: val.avgNetR,
      drawdown: val.maxDrawdown,
      tradingCosts: val.totalExecutionCost,
      verdict: val.verdict,
    });
  }

  const atrCheck = verifyAtrTrailingCohort(cohort, radar.charges, now);
  const accountingCheckExit01 = verifyLedgerAccounting(tradesByExit.get("EXIT-01")!);
  const accountingCheckExit04 = verifyLedgerAccounting(tradesByExit.get("EXIT-04")!);

  // Report B — Breakout Strategy Performance (under EXIT-04 ATR trailing)
  const atrTrades = tradesByExit.get("EXIT-04")!;
  const reportB_breakouts: Array<Record<string, unknown>> = [];
  for (const sid of BREAKOUT_STRATEGIES) {
    for (const style of profiles) {
      for (const side of ["BUY", "SELL"] as const) {
        const sub = atrTrades.filter((t) => t.strategyId === sid && t.profile === style && t.side === side);
        if (sub.length === 0) continue;
        const val = validateTradesV4(sub, 0, 100);
        const failedBo = sub.filter((t) => t.lifecycle === "COMPLETED" && t.breakoutClass === "FAILED").length;
        reportB_breakouts.push({
          strategy: sid,
          style,
          side,
          trades: val.completed,
          open: val.open,
          winRatePct: val.winRatePct,
          pf: val.profitFactor,
          falseBreakoutRatePct: val.completed > 0 ? Math.round((failedBo / val.completed) * 1000) / 10 : null,
          netPnl: val.realisedNetPnl,
          verdict: val.verdict,
        });
      }
    }
  }

  const breakoutClassification = summarizeBreakoutClassifications(atrTrades);
  const entryComparison = (Object.keys(breakoutEntryStats) as EntryModelV4Id[]).map((em) => {
    const st = breakoutEntryStats[em];
    const sum = summarizeCanonicalLedger(st.trades);
    return { entryModel: em, executed: st.executed, missed: st.missed, completed: sum.completed, netPnl: sum.realisedNetPnl, pf: sum.profitFactor, avgNetR: sum.avgNetR };
  });

  // Report C — Pre-registered Experiment Matrix (EXP-01..EXP-10) across P01..P07
  const swingPriorities = new Set(["FUT-02", "FUT-10", "FUT-14", "FUT-11"]);
  const experiments: Array<{ id: ExperimentV4Id; group: string; exit: ExitModelV4Id; filter: (t: CanonicalTradeRecord) => boolean }> = [
    { id: "EXP-01", group: "All strategies", exit: "EXIT-01", filter: () => true },
    { id: "EXP-02", group: "All strategies", exit: "EXIT-04", filter: () => true },
    { id: "EXP-03", group: "Breakout strategies", exit: "EXIT-01", filter: (t) => BREAKOUT_STRATEGIES.has(t.strategyId) },
    { id: "EXP-04", group: "Breakout strategies", exit: "EXIT-04", filter: (t) => BREAKOUT_STRATEGIES.has(t.strategyId) },
    { id: "EXP-05", group: "Breakout strategies", exit: "EXIT-02", filter: (t) => BREAKOUT_STRATEGIES.has(t.strategyId) },
    { id: "EXP-06", group: "Swing research candidates", exit: "EXIT-01", filter: (t) => t.profile === "SWING" && swingPriorities.has(t.strategyId) && t.side === "BUY" },
    { id: "EXP-07", group: "Swing research candidates", exit: "EXIT-04", filter: (t) => t.profile === "SWING" && swingPriorities.has(t.strategyId) && t.side === "BUY" },
    { id: "EXP-08", group: "OI Build-up", exit: "EXIT-04", filter: (t) => t.strategyId === "FUT-02" },
    { id: "EXP-09", group: "Momentum", exit: "EXIT-04", filter: (t) => t.strategyId === "FUT-01" || t.strategyId === "FUT-10" },
    { id: "EXP-10", group: "Sector Strength", exit: "EXIT-04", filter: (t) => t.strategyId === "FUT-14" },
  ];

  const reportC_portfolios: Array<Record<string, unknown>> = [];
  for (const exp of experiments) {
    const baseList = tradesByExit.get(exp.exit)!.filter(exp.filter);
    const val = validateTradesV4(baseList, forwardShadow.completedOutcomes, 100);
    for (const cap of PORTFOLIO_CAPITALS) {
      const sim = simulatePortfolioV4(baseList, cap.capital);
      reportC_portfolios.push({
        experiment: exp.id,
        group: exp.group,
        exitModel: exp.exit,
        capital: cap.label,
        trades: sim.taken,
        rejected: sim.rejected,
        insuffCap: sim.insuffCap,
        netReturnPct: sim.returnPct,
        netPnl: sim.netPnl,
        drawdownPct: sim.drawdownPct,
        pf: sim.profitFactor,
        verdict: val.verdict,
      });
    }
  }

  // Stress tests STRESS-01..STRESS-08 on EXP-02 (All + EXIT-04)
  const stressTests: Array<{ id: StressTestV4Id; label: string; run: () => CanonicalTradeRecord[] }> = [
    { id: "STRESS-01", label: "Existing costs (2 bps, 0.02% spread)", run: () => atrTrades },
    { id: "STRESS-02", label: "Increased spread (0.08% spread)", run: () => cohort.map((i) => simulateSingleExitV4({ ...i, spreadPct: 0.08 }, "EXIT-04", radar.charges, now).trade) },
    { id: "STRESS-03", label: "Increased slippage (6 bps)", run: () => cohort.map((i) => simulateSingleExitV4({ ...i, slippageBps: 6 }, "EXIT-04", radar.charges, now).trade) },
    { id: "STRESS-04", label: "Delayed entry (+1 bar)", run: () => cohort.filter((i) => i.fillIndex + 1 < i.bars.length).map((i) => simulateSingleExitV4({ ...i, fillIndex: i.fillIndex + 1, rawEntry: i.bars[i.fillIndex + 1].open }, "EXIT-04", radar.charges, now).trade) },
    { id: "STRESS-05", label: "Overnight gap penalty (gap-exit extra 5 bps)", run: () => atrTrades.map((t) => (t.gapExit ? { ...t, realisedPnl: Math.round((t.realisedPnl - t.accounting.rawExitPrice * t.lotSize * 0.0005) * 100) / 100 } : t)) },
    { id: "STRESS-06", label: "Reduced liquidity (spread 0.06% + 4 bps slip)", run: () => cohort.map((i) => simulateSingleExitV4({ ...i, spreadPct: 0.06, slippageBps: 4 }, "EXIT-04", radar.charges, now).trade) },
    { id: "STRESS-07", label: "Missing OI observations (exclude FUT-02/FUT-16)", run: () => atrTrades.filter((t) => t.strategyId !== "FUT-02" && t.strategyId !== "FUT-16") },
    { id: "STRESS-08", label: "High-volatility market conditions only", run: () => atrTrades.filter((t) => t.volatilityRegime === "HIGH_VOLATILITY" || t.volatilityRegime === "VOLATILITY_EXPANSION") },
  ];
  const stressResults = stressTests.map((st) => {
    const res = summarizeCanonicalLedger(st.run());
    return { stressId: st.id, scenario: st.label, completed: res.completed, netPnl: res.realisedNetPnl, pf: res.profitFactor, avgNetR: res.avgNetR, drawdown: res.maxDrawdown };
  });

  // Load V3 summary for Report D comparison if present
  let v3D: Record<string, unknown> | null = null;
  const v3Root = path.resolve("storage", "futures-v3");
  if (existsSync(v3Root)) {
    const latestV3 = readdirSync(v3Root).sort().reverse()[0];
    const p = latestV3 ? path.join(v3Root, latestV3, "v3-summary.json") : null;
    if (p && existsSync(p)) {
      const parsed = JSON.parse(readFileSync(p, "utf8")) as { reportD?: Array<Record<string, unknown>> };
      v3D = parsed.reportD?.[3] ?? null;
    }
  }

  const v4Baseline = summarizeCanonicalLedger(tradesByExit.get("EXIT-01")!);
  const v4Atr = summarizeCanonicalLedger(atrTrades);
  const v4PortP05 = simulatePortfolioV4(atrTrades, 2_500_000);
  const reportD = [
    { version: "V3 (Baseline T2)", completedTrades: v3D?.completedTrades ?? "—", grossPnl: "—", tradingCosts: v3D?.tradingCosts ?? "—", netPnl: v3D?.netPnl ?? "—", winRatePct: "—", pf: v3D?.profitFactor ?? "—", netExpectancy: v3D?.netExpectancy ?? "—", avgNetR: "—", drawdown: v3D?.drawdown ?? "—", portfolioReturnPct: v3D?.portfolioReturnPct ?? "—", validatedStrategies: 0 },
    { version: "V4 Canonical Baseline (EXIT-01)", completedTrades: v4Baseline.completed, grossPnl: v4Baseline.grossPnl, tradingCosts: v4Baseline.totalExecutionCost, netPnl: v4Baseline.realisedNetPnl, winRatePct: v4Baseline.winRatePct, pf: v4Baseline.profitFactor, netExpectancy: v4Baseline.netExpectancy, avgNetR: v4Baseline.avgNetR, drawdown: v4Baseline.maxDrawdown, portfolioReturnPct: simulatePortfolioV4(tradesByExit.get("EXIT-01")!, 2_500_000).returnPct, validatedStrategies: 0 },
    { version: "V4 Adaptive ATR Trail (EXIT-04)", completedTrades: v4Atr.completed, grossPnl: v4Atr.grossPnl, tradingCosts: v4Atr.totalExecutionCost, netPnl: v4Atr.realisedNetPnl, winRatePct: v4Atr.winRatePct, pf: v4Atr.profitFactor, netExpectancy: v4Atr.netExpectancy, avgNetR: v4Atr.avgNetR, drawdown: v4Atr.maxDrawdown, portfolioReturnPct: v4PortP05.returnPct, validatedStrategies: reportA_exits.filter((e) => e.verdict === "CANDIDATE_FOR_ADMIN_APPROVAL").length },
  ];

  // Report E — Trade-level Verification (first 50 completed EXIT-04 trades)
  const reportE = atrTrades.filter((t) => t.lifecycle === "COMPLETED").slice(0, 50).map((t) => ({
    instrument: t.symbol,
    strategy: `${t.strategyId} (${t.profile})`,
    side: t.side,
    entry: t.accounting.entryFillPrice,
    initialSL: t.initialStopLoss,
    finalTrailingSL: t.finalTrailingStopLoss,
    exit: t.accounting.exitFillPrice,
    mfeR: t.mfeR,
    maeR: t.maeR,
    costs: t.accounting.totalExecutionCost,
    netPnl: t.realisedPnl,
    reason: t.exitReason,
  }));

  const summary = {
    frozenConfig: V4_FROZEN_CONFIG,
    generatedAt: new Date(now).toISOString(),
    outDir,
    reconciliation: {
      accountingExit01: accountingCheckExit01,
      accountingExit04: accountingCheckExit04,
      atrVerification: atrCheck.verification,
      unionSignalSides,
      untriggeredCount: untriggeredSignals.length,
    },
    reportA_exits,
    reportB_breakouts,
    breakoutClassification,
    entryComparison,
    reportC_portfolios,
    stressResults,
    reportD,
    reportE,
    forwardShadow,
  };

  const writeCsv = (name: string, rows: Array<Record<string, unknown>>) => {
    if (!rows.length) return;
    const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    const esc = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "string" ? `"${v.replace(/"/g, '""')}"` : String(v));
    writeFileSync(path.join(outDir, name), [keys.join(","), ...rows.map((r) => keys.map((k) => esc(r[k])).join(","))].join("\n") + "\n");
  };

  writeCsv("Report_A_Exit_Models.csv", reportA_exits);
  writeCsv("Report_B_Breakout_Performance.csv", reportB_breakouts);
  writeCsv("Report_C_Portfolio_Comparison.csv", reportC_portfolios);
  writeCsv("Report_D_Version_Comparison.csv", reportD as unknown as Array<Record<string, unknown>>);
  writeCsv("Report_E_Trade_Verification.csv", reportE as unknown as Array<Record<string, unknown>>);
  writeCsv("V4_Breakout_Classifications.csv", breakoutClassification as unknown as Array<Record<string, unknown>>);
  writeCsv("V4_Entry_Comparison.csv", entryComparison as unknown as Array<Record<string, unknown>>);
  writeCsv("V4_Stress_Tests.csv", stressResults as unknown as Array<Record<string, unknown>>);
  writeFileSync(path.join(outDir, "v4-summary.json"), JSON.stringify(summary, null, 2));

  void DEFAULT_PORTFOLIO_CONSTRAINTS;
  return summary;
}
