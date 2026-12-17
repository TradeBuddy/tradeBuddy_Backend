import { createWriteStream, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createGzip, type Gzip } from "node:zlib";
import { prisma } from "../../../config/database.js";
import { logger } from "../../../utils/logger.js";
import { getActive } from "../../../services/engineConfig.service.js";
import * as repo from "../repositories/futuresInstrument.repository.js";
import { aggregateTo4h, closedBars, toBars, type Timeframe } from "../calculations/candles.js";
import { RADAR_CONFIG_KEY, radarConfig, type RadarConfig } from "../configurations/radar.config.js";
import { BACKTEST_CONFIG_KEY, backtestConfig, type BacktestConfig } from "../configurations/backtest.config.js";
import { PROFILE_TIMEFRAMES, type Profile } from "../strategies/types.js";
import type { Bar } from "../types/futures.types.js";
import { listContracts } from "../services/futuresContracts.service.js";
import { getPredictions } from "../services/futuresPrediction.service.js";
import { scanSymbolSets, type ReplayMode, type ReplayScan, type ScanInput } from "./scanner.js";
import type { CalendarEvent } from "../calculations/contextFilters.js";
import { ALL_STRATEGIES } from "../strategies/catalog.js";
import { judgeReplayVerdict, type ReplayVerdictRecord } from "../services/futuresEvidence.service.js";
import { seriesContext, simulate, statusEpisodes, toRecommendations, type Recommendation, type Scenario, type SeriesContext, type SimulatedTrade } from "./simulate.js";
import { confidenceBucket, DEFAULT_RULES, explainTrade, groupBy, istDate, istMonth, istQuarter, istTime, sessionBucket, simulatePortfolio, summarize, validate, type Summary, type ValidationRules } from "./analysis.js";
import { toCsv, toXlsx, type Cell, type Table } from "./export.js";
import { sectorOf } from "../../../services/sector.service.js";
import { compareFilters, dailyContext, FILTER_STUDY_MIN_TRADES, sectorDirection, type DailyContext, type FilterComparisonRow, type StudyTrade } from "./filterComparison.js";
import { auditTrades, EVALUATION_VERSION, experimentOf, intelFor, toEvalTrade, type IntelRecord, type TaggedTrade } from "./strategyIntel.js";
import { degradationOf, metricsOf, type EvalTrade, type StrategyMetrics, type ValidationRequirements } from "../calculations/strategyValidation.js";
import { flatten } from "../services/futuresSignal.service.js";
import { env } from "../../../config/env.js";
import { marketDataConfigSchema } from "../configurations/marketData.config.js";
import { futuresContextAt, type CandleOI } from "./historicalContext.js";
import type { HistoricalFuturesContext } from "../strategies/backtest.js";

/**
 * Futures signal replay and validation (research only - never places orders, never activates a strategy).
 * 1. Audits the stored history. 2. Replays it bar by bar through the production engine. 3. Turns scans into unique
 * recommendations (live dedupe rule). 4. Simulates them under the original plan and predefined variations, with charges
 * and slippage. 5. Validates each strategy-direction on walk-forward windows and an untouched out-of-sample slice.
 * 6. Writes every table as CSV + one Excel workbook + a Markdown report, and keeps every recommendation in the DB.
 */

const DAY = 86_400_000;
const HISTORY_DAYS = 1900;
const PROFILES: Profile[] = ["SWING", "POSITIONAL", "INTRADAY"];
const TF_LABEL: Record<Profile, string> = { INTRADAY: "15m entry · 1H confirm · 4H primary", SWING: "1H entry · 4H confirm · Daily primary", POSITIONAL: "4H entry · Daily confirm · Weekly primary" };
const ENTRY_MINUTES: Record<Profile, number> = { INTRADAY: 15, SWING: 60, POSITIONAL: 240 };

/** Strategies named in the validation brief; the six P0 strategies are the only ones implemented in production. */
export const NAMED_STRATEGIES = [
  "Trend Following", "OI Buildup", "Trend Pullback", "Resistance Breakout", "Support Breakdown", "VWAP Continuation", "VWAP Reversal",
  "Opening Range Breakout", "Momentum Continuation", "EMA Crossover", "Supertrend", "Mean Reversion", "Consolidation Breakout",
  "Failed Breakout Reversal", "Previous Day High/Low Breakout",
];

export interface ReplayOptions {
  profiles?: Profile[]; symbols?: string[]; rules?: Partial<ValidationRules>; outDir?: string;
  /** Research: build 15m / 1h bars from the stored 1-minute history (2022 on) and weekly bars from daily, not the short native intervals. */
  longHistory?: boolean;
  /** Research: feed point-in-time futures price / OI context from the stored near-month 5-minute futures candles. */
  futuresContext?: boolean;
  /** Research: give index futures the near-month contract's real traded volume (index spot has none); index bars before the futures data are dropped. Needs futuresContext. */
  indexFuturesVolume?: boolean;
  /** Research: radar configuration overrides for this run only (e.g. positionalRewardRiskBasis). */
  radarOverride?: Partial<RadarConfig>;
}

interface ProfileRun {
  profile: Profile;
  mode: ReplayMode;
  scanCount: number;
  dates: Set<string>;
  latestBySymbol: Map<string, ReplayScan>;
  classCounts: Record<"READY" | "WATCH" | "EMERGING" | "AVOID" | "NO_TRADE" | "DATA_UNAVAILABLE", number>;
  directionCounts: { BUY: number; SELL: number };
  signalCounts: { BUY: number; SELL: number; WATCH: number; OTHER_NO_TRADE: number };
  conflictingScans: number;
  reasonCodeCounts: Map<string, number>;
  recommendations: Recommendation[];
  duplicates: number;
  executions: Map<string, { trade: SimulatedTrade | null; notExecuted: string | null }>;
  hypothetical: Map<string, SimulatedTrade | null>;
  subsequentMovePct: Map<string, number | null>;
  scenarioTrades: Map<string, SimulatedTrade[]>;
  scenarioUnfilled: Map<string, number>;
  period: { from: number; to: number };
  symbols: string[];
  dayInfo: Map<string, { gapPct: number | null; event: boolean }>;
  stopAtr: Map<string, number | null>;
  /** WATCH / AVOID / EMERGING episodes of the production set, with HYPOTHETICAL outcomes (never in portfolio returns). */
  episodes: Recommendation[];
  episodeOutcome: Map<string, { trade: SimulatedTrade | null; notExecuted: string | null }>;
  episodeMovePct: Map<string, number | null>;
  /** Every strategy evaluated on its own (spec: independently backtestable). */
  perStrategy: Map<string, { recommendations: Recommendation[]; duplicates: number; trades: SimulatedTrade[]; watch: number; avoid: number; notExecuted: number; tagged: TaggedTrade[]; issued: Record<string, number>; dataUnavailable: Record<string, number> }>;
  /** Direction-filter study (filterComparison.ts): production setups READY with the market-trend filter off, simulated on the original plan. */
  filterStudy: StudyTrade[];
}

function scenariosFor(profile: Profile): Scenario[] {
  const base: Scenario = { id: "S00", label: "Original plan (entry zone, original stop, original target)", entry: "ENTRY_ZONE", stop: { kind: "ORIGINAL" }, exit: { kind: "ORIGINAL" }, slippageBps: 2, charges: true };
  const v = (id: string, label: string, over: Partial<Scenario>): Scenario => ({ ...base, ...over, id, label });
  const hold = profile === "INTRADAY" ? [[1, "15 min"], [2, "30 min"], [4, "60 min"], [8, "120 min"]] : profile === "SWING" ? [[7, "1 trading day"], [21, "3 trading days"], [35, "5 trading days"]] : [[2, "1 trading day"], [6, "3 trading days"], [10, "5 trading days"]];
  return [
    base,
    v("E01", "Entry: next bar open (market)", { entry: "NEXT_OPEN" }),
    v("E02", "Entry: one confirmation candle", { entry: "CONFIRM_1" }),
    v("E03", "Entry: two confirmation candles", { entry: "CONFIRM_2" }),
    v("E04", "Entry: delayed one bar", { entry: "DELAY_1_BAR" }),
    v("E05", "Entry: pullback to EMA21 (limit, unfilled if not touched)", { entry: "PULLBACK_EMA" }),
    v("E06", "Entry: retest half an ATR back (limit)", { entry: "RETEST" }),
    v("E07", "Entry: skip when already > 1.5 ATR beyond EMA21", { entry: "NOT_EXTENDED" }),
    v("E08", "Entry: no new intraday entry at or after 14:30", { entry: "BEFORE_1430" }),
    v("L01", "Stop: 0.25% fixed", { entry: "NEXT_OPEN", stop: { kind: "PERCENT", value: 0.25 } }),
    v("L02", "Stop: 0.50% fixed", { entry: "NEXT_OPEN", stop: { kind: "PERCENT", value: 0.5 } }),
    v("L03", "Stop: 0.75% fixed", { entry: "NEXT_OPEN", stop: { kind: "PERCENT", value: 0.75 } }),
    v("L04", "Stop: 1% fixed", { entry: "NEXT_OPEN", stop: { kind: "PERCENT", value: 1 } }),
    v("L05", "Stop: 1 ATR", { entry: "NEXT_OPEN", stop: { kind: "ATR", value: 1 } }),
    v("L06", "Stop: 1.5 ATR", { entry: "NEXT_OPEN", stop: { kind: "ATR", value: 1.5 } }),
    v("L07", "Stop: 2 ATR", { entry: "NEXT_OPEN", stop: { kind: "ATR", value: 2 } }),
    v("X01", "Exit: 1:1 reward-risk", { exit: { kind: "RR", value: 1 } }),
    v("X02", "Exit: 1:1.5 reward-risk", { exit: { kind: "RR", value: 1.5 } }),
    v("X03", "Exit: 1:2 reward-risk", { exit: { kind: "RR", value: 2 } }),
    v("X04", "Exit: 1:3 reward-risk", { exit: { kind: "RR", value: 3 } }),
    v("X05", "Exit: trailing stop after 1R", { exit: { kind: "TRAILING" } }),
    v("X06", "Exit: break-even stop after 1R", { exit: { kind: "BREAKEVEN" } }),
    v("X07", "Exit: partial booking (half at 1R, rest at 2R, stop to entry)", { exit: { kind: "PARTIAL" } }),
    v("X08", "Exit: opposite signal", { exit: { kind: "OPPOSITE_SIGNAL" } }),
    v("X09", "Exit: close crosses EMA21", { exit: { kind: "EMA" } }),
    v("X10", "Exit: Supertrend flips", { exit: { kind: "SUPERTREND" } }),
    v("X11", "Exit: end of day", { exit: { kind: "END_OF_DAY" } }),
    ...hold.map(([n, label], k) => v(`H0${k + 1}`, `Hold: ${label}`, { exit: { kind: "HOLD_BARS", value: n as number } })),
    v("C01", "Costs: none (theoretical baseline)", { slippageBps: 0, charges: false }),
    v("C02", "Costs: double slippage (4 bps)", { slippageBps: 4 }),
    v("C03", "Costs: high-volatility slippage (10 bps)", { slippageBps: 10 }),
    v("C04", "Costs: delayed execution (one bar) + normal costs", { entry: "DELAY_1_BAR" }),
  ];
}

/** Weekly bars (Monday 00:00 IST) from daily bars. */
function weeklyFromDaily(daily: Bar[]): Bar[] {
  const out: Bar[] = [];
  for (const b of daily) {
    const istDayNo = Math.floor((b.time + 19_800_000) / DAY);
    const monday = (istDayNo - ((istDayNo + 3) % 7)) * DAY - 19_800_000; // 1970-01-01 was a Thursday
    const last = out[out.length - 1];
    if (last && last.time === monday) {
      last.high = Math.max(last.high, b.high); last.low = Math.min(last.low, b.low); last.close = b.close;
      last.volume = (last.volume ?? 0) + (b.volume ?? 0);
    } else out.push({ ...b, time: monday });
  }
  return out;
}

let LONG_HISTORY = false;
const MINUTE_TF: Partial<Record<Timeframe, number>> = { "15minute": 15, "1hour": 60 };

async function loadBars(instrumentId: string, tf: Timeframe, hasVolume: boolean, now: number, cache: Map<string, Bar[]>): Promise<Bar[]> {
  const key = tf === "4hour" ? "1hour" : tf;
  if (!cache.has(key)) {
    const from = new Date(now - HISTORY_DAYS * DAY), to = new Date(now);
    let rows: Awaited<ReturnType<typeof repo.findCandles>> | null = null;
    if (LONG_HISTORY && MINUTE_TF[key as Timeframe]) {
      const agg = await repo.aggregateMinuteCandles(instrumentId, MINUTE_TF[key as Timeframe]!, from, to);
      if (agg.length) rows = agg as unknown as typeof rows;
    }
    if (LONG_HISTORY && key === "week") cache.set(key, closedBars(weeklyFromDaily(await loadBars(instrumentId, "day", hasVolume, now, cache)), "week", now));
    else cache.set(key, closedBars(toBars(rows ?? await repo.findCandles(instrumentId, key, from, to), hasVolume), key as Timeframe, now));
  }
  const base = cache.get(key)!;
  return tf === "4hour" ? aggregateTo4h(base, now) : base;
}

/** The market-trend benchmark's daily bars (NIFTY by default), or null when the filter is off / the data is missing. */
async function benchmarkDaily(radar: RadarConfig, now: number): Promise<Bar[] | null> {
  if (!radar.marketTrendFilter.enabled) return null;
  const bench = (await listContracts(now)).find((c) => c.underlying === radar.marketTrendFilter.benchmark && c.spotInstrumentKey);
  const id = bench ? (await repo.findIdsByKeys([bench.spotInstrumentKey!]))[0]?.id : undefined;
  return id ? loadBars(id, "day", false, now, new Map()) : null;
}

/** Context-filter inputs: the stored economic calendar (high / medium impact) and India VIX daily bars. */
async function contextInputs(now: number): Promise<{ calendar: CalendarEvent[]; vixDaily: Bar[] | null }> {
  const rows = await prisma.marketEvent.findMany({ where: { riskLevel: { in: ["HIGH", "MEDIUM"] }, startDate: { gte: new Date(now - HISTORY_DAYS * DAY) } }, select: { name: true, startDate: true, marketsAffected: true } });
  const calendar = rows.map((e) => ({ t: e.startDate.getTime(), name: e.name, markets: e.marketsAffected })).sort((a, b) => a.t - b.t);
  const vixId = (await repo.findIdsByKeys(["NSE_INDEX|India VIX"]))[0]?.id;
  return { calendar, vixDaily: vixId ? await loadBars(vixId, "day", false, now, new Map()) : null };
}

// --- Futures context from the stored near-month 5-minute futures (research) ---------------------------------------------

let FUTURES_CONTEXT = false;
let INDEX_FUTURES_VOLUME = false;

/**
 * Near-month futures volume per 5-minute bucket (bucket start ms), rolled with the same rule as the OI context.
 * Contracts are visited nearest expiry first, so each bucket takes the nearest contract still before its roll date.
 */
async function nearMonthVolume(underlying: string): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  for (const c of await futuresSeries(underlying)) for (const m of c.minutes) {
    const start = m.time - 240_000;
    if (start < c.expiryAt - ROLL_MS && !out.has(start) && m.volume !== null) out.set(start, m.volume);
  }
  return out;
}
/** Bars with the futures volume of their buckets; bars before the first futures bucket are dropped (no volume is invented). */
function withFuturesVolume(bars: Bar[], tfMs: number, vol: Map<number, number>): Bar[] {
  if (!vol.size) return bars;
  const first = Math.min(...vol.keys());
  return bars.filter((b) => b.time >= first).map((b) => {
    let v = 0;
    for (let t = b.time; t < b.time + tfMs; t += 300_000) v += vol.get(t) ?? 0;
    return { ...b, volume: v };
  });
}
const futuresCache = new Map<string, Promise<Array<{ expiryAt: number; minutes: CandleOI[]; daily: CandleOI[] }>>>();
const ROLL_MS = 2 * DAY; // roll to the next contract two days before expiry (liquidity moves before the last day)

/** Every stored contract of an underlying: 5-minute candles + per-day closing price / OI, by expiry. */
function futuresSeries(underlying: string) {
  if (!futuresCache.has(underlying)) futuresCache.set(underlying, (async () => {
    const rows = await repo.findFuturesFiveMinute(underlying);
    const byExpiry = new Map<number, CandleOI[]>();
    for (const r of rows) {
      const e = r.expiry.getTime();
      if (!byExpiry.has(e)) byExpiry.set(e, []);
      // A 5-minute bar's close is known at time + 5 min; shifted by +4 min so lastClosedMinute's "time + 1 min" = its real close (no look-ahead).
      byExpiry.get(e)!.push({ time: r.timestamp.getTime() + 240_000, open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: r.volume === null ? null : Number(r.volume), oi: r.oi === null ? null : Number(r.oi) });
    }
    return [...byExpiry].filter(([, m]) => m.length).sort((a, b) => a[0] - b[0]).map(([e, minutes]) => {
      const daily: CandleOI[] = [];
      for (const m of minutes) {
        const day = Math.floor((m.time + 19_800_000) / DAY) * DAY - 19_800_000;
        const last = daily[daily.length - 1];
        if (last && last.time === day) { last.close = m.close; if (m.oi !== null) last.oi = m.oi; }
        else daily.push({ time: day, open: m.open, high: m.high, low: m.low, close: m.close, volume: null, oi: m.oi });
      }
      // Stored expiry = the expiry date's 23:59:59 IST; the contract settles at 15:30 IST that day.
      return { expiryAt: Math.floor((e + 19_800_000) / DAY) * DAY - 19_800_000 + 15.5 * 3_600_000, minutes, daily };
    });
  })());
  return futuresCache.get(underlying)!;
}

/** Point-in-time futures context: the near-month contract live at t (rolled two days before expiry). */
async function nearMonthContext(underlying: string, segment: "INDEX" | "STOCK", entry: Bar[], entryMinutes: number): Promise<((t: number) => HistoricalFuturesContext | null) | undefined> {
  const series = await futuresSeries(underlying);
  if (!series.length) return undefined;
  const md = marketDataConfigSchema.parse({});
  const spotClose = new Map<number, number>();
  for (const b of entry) spotClose.set(b.time + entryMinutes * 60_000, b.close);
  return (t: number) => {
    const contract = series.find((s) => s.expiryAt - ROLL_MS > t && s.minutes[0].time <= t);
    if (!contract) return null;
    return futuresContextAt({
      t, minutes: contract.minutes, daily: contract.daily, expiryAt: contract.expiryAt, spotAt: spotClose.get(t) ?? null, segment,
      riskFreeRate: env.market.riskFreeRate, dividendYield: md.stockDividendYield, observationWindow: 3, stepMinutes: 5, maxStalenessMs: 10 * 60_000, sector: null,
    });
  };
}

// --- Phase 1: data audit ------------------------------------------------------------------------------------------------

export async function dataAudit(): Promise<Table> {
  const q = (s: string) => prisma.$queryRawUnsafe(s) as Promise<Array<Record<string, unknown>>>;
  const rows: Cell[][] = [];
  const iso = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : "—");
  for (const r of await q(`select c.interval, count(distinct c."instrumentId")::int inst, count(*)::int n, min(c.timestamp) mn, max(c.timestamp) mx, count(*) filter (where c."openInterest" > 0)::int oi from "Candle" c join "Instrument" i on i.id=c."instrumentId" where i."instrumentType" in ('INDEX','EQUITY') group by 1 order by 1`)) {
    rows.push([`Spot OHLCV candles (${r.interval})`, "AVAILABLE", `${r.inst} instruments, ${r.n} candles`, iso(r.mn), iso(r.mx), Number(r.oi) > 0 ? "has OI" : "no OI on spot candles", "Used as the futures price proxy (no futures-contract candles stored)"]);
  }
  const fut = (await q(`select count(*)::int n from "Candle" c join "Instrument" i on i.id=c."instrumentId" where i."instrumentType"='FUTURE'`))[0];
  rows.push(["Futures contract OHLCV candles", Number(fut.n) > 0 ? "PARTIAL" : "MISSING", `${fut.n} candles`, "—", "—", "", "Spot candles stand in; basis assumed 0 in replay"]);
  const snap = (await q(`select count(*)::int n, min(s."capturedAt") mn, max(s."capturedAt") mx from "MarketSnapshot" s join "Instrument" i on i.id=s."instrumentId" where i."instrumentType"='FUTURE' and s.oi is not null`))[0];
  rows.push(["Open interest and OI change", "MISSING (history)", `${snap.n} live futures snapshots only`, iso(snap.mn), iso(snap.mx), "", "OI factors score as missing; OI Buildup (FUT-02) can't be replayed"]);
  const lots = (await q(`select count(*)::int n, count(distinct "lotSize")::int d, min(expiry) mn, max(expiry) mx from "Instrument" where "instrumentType"='FUTURE'`))[0];
  rows.push(["Historical lot sizes", "MISSING (history)", `${lots.n} current contracts, ${lots.d} distinct lot sizes`, "—", "—", "", "Today's lot sizes applied to the whole period"]);
  rows.push(["Futures expiry and rollover history", "MISSING (history)", `only current contracts (expiries ${iso(lots.mn)} to ${iso(lots.mx)})`, "—", "—", "", "Expiry check reported as unknown; expiry/rollover sessions not testable"]);
  const vix = (await q(`select count(*)::int n, min(c.timestamp) mn, max(c.timestamp) mx from "Candle" c join "Instrument" i on i.id=c."instrumentId" where i.symbol ilike '%VIX%' and c.interval='day'`))[0];
  rows.push(["India VIX", Number(vix.n) > 0 ? "AVAILABLE" : "MISSING", `${vix.n} daily candles`, iso(vix.mn), iso(vix.mx), "", "Not an input of the production futures engine"]);
  rows.push(["Trading holidays", "AVAILABLE", "exchange calendar (services/exchangeCalendar)", "—", "—", "", "Used by the engine's trading-day counts"]);
  const ev = (await q(`select count(*)::int n, count(*) filter (where "riskLevel"='HIGH')::int h, min("startDate") mn, max("startDate") mx from "MarketEvent"`))[0];
  rows.push(["Economic event calendar", "AVAILABLE", `${ev.n} events (${ev.h} high impact)`, iso(ev.mn), iso(ev.mx), "", "Used by the engine's event check during replay"]);
  rows.push(["Historical margin requirements", "MISSING", "no SPAN / exposure margin history", "—", "—", "", "Trades limited by risk budget and position count only"]);
  const dup = (await q(`select count(*)::int d from (select "instrumentId", interval, timestamp from "Candle" group by 1,2,3 having count(*) > 1) x`))[0];
  rows.push(["Duplicate candles", Number(dup.d) === 0 ? "NONE FOUND" : "FOUND", `${dup.d} duplicate keys`, "—", "—", "", "Unique key (instrument, interval, timestamp) enforced"]);
  const gaps = (await q(`select count(*)::int days, count(distinct sym)::int syms from (select i.symbol sym, (c.timestamp at time zone 'UTC' at time zone 'Asia/Kolkata')::date d, count(*) n from "Candle" c join "Instrument" i on i.id=c."instrumentId" where c.interval='1hour' and i."instrumentType" in ('INDEX','EQUITY') group by 1,2 having count(*) < 6) x`))[0];
  rows.push(["Missing hourly candles (sessions with < 6 bars)", Number(gaps.days) > 0 ? "SOME" : "NONE", `${gaps.days} symbol-days across ${gaps.syms} symbols`, "—", "—", "", "Half sessions / gaps kept as-is; nothing filled in"]);
  rows.push(["Indicator warm-up", "APPLIED", "60 closed bars on entry, confirmation and primary timeframes", "—", "—", "", "Scans before warm-up are skipped (same rule as the live engine)"]);
  return { name: "Data audit", columns: ["Data", "Status", "Coverage", "From", "To", "Notes", "Effect on the replay"], rows };
}

// --- Phase 3-5: replay one profile ---------------------------------------------------------------------------------------

async function writeScanLine(gz: Gzip, line: string): Promise<void> {
  if (!gz.write(line)) {
    await new Promise<void>((resolve) => gz.once("drain", resolve));
  }
}

async function replayProfile(profile: Profile, radar: RadarConfig, configVersion: number | null, bt: BacktestConfig, symbols: string[] | undefined, now: number, scansGz?: Gzip): Promise<ProfileRun> {
  const contracts = (await listContracts(now)).filter((c) => c.contractMonth === "CURRENT" && c.spotInstrumentKey && (!symbols?.length || symbols.includes(c.underlying)));
  const ids = new Map((await repo.findIdsByKeys(contracts.map((c) => c.spotInstrumentKey!))).map((r) => [r.instrumentKey, r.id]));
  const events = await repo.findHighImpactEvents(new Date(now - HISTORY_DAYS * DAY), new Date(now + DAY));
  const windowMs = radar.eventWindowHours * 3_600_000;
  const eventAt = (t: number, u: string) => {
    const hit = events.find((e) => Math.abs(new Date(e.startDate).getTime() - t) <= windowMs && (e.marketsAffected.length === 0 || e.marketsAffected.includes("MARKET") || e.marketsAffected.includes(u)));
    return { available: true, blockingEvent: hit ? `${hit.name} at ${new Date(hit.startDate).toISOString().slice(0, 16)} UTC` : null };
  };
  const tfs = PROFILE_TIMEFRAMES[profile];
  const mode: ReplayMode = "PRODUCTION";
  const run: ProfileRun = {
    profile, mode, scanCount: 0, dates: new Set(), latestBySymbol: new Map(),
    classCounts: { READY: 0, WATCH: 0, EMERGING: 0, AVOID: 0, NO_TRADE: 0, DATA_UNAVAILABLE: 0 },
    directionCounts: { BUY: 0, SELL: 0 },
    signalCounts: { BUY: 0, SELL: 0, WATCH: 0, OTHER_NO_TRADE: 0 },
    conflictingScans: 0, reasonCodeCounts: new Map(),
    recommendations: [], duplicates: 0, executions: new Map(), hypothetical: new Map(), subsequentMovePct: new Map(),
    scenarioTrades: new Map(), scenarioUnfilled: new Map(), period: { from: Infinity, to: 0 }, symbols: [], dayInfo: new Map(), stopAtr: new Map(),
    episodes: [], episodeOutcome: new Map(), episodeMovePct: new Map(), perStrategy: new Map(), filterStudy: [],
  };
  const strategies = ALL_STRATEGIES.filter((x) => x.profiles.includes(profile));
  for (const st of strategies) run.perStrategy.set(st.id, { recommendations: [], duplicates: 0, trades: [], watch: 0, avoid: 0, notExecuted: 0, tagged: [], issued: {}, dataUnavailable: {} });
  const keepCandidates = (x: ReplayScan) => x.classStatus === "READY" || x.classStatus === "WATCH" || x.classStatus === "AVOID";
  const sets: NonNullable<ScanInput["sets"]> = [{ key: "COMBINED", enabled: radar.enabledStrategies as string[] }, ...strategies.map((st) => ({ key: st.id, enabled: [st.id], keep: keepCandidates }))];
  const scenarios = scenariosFor(profile);
  for (const s of scenarios) { run.scenarioTrades.set(s.id, []); run.scenarioUnfilled.set(s.id, 0); }
  const eventDays = new Set(events.map((e) => istDate(new Date(e.startDate).getTime())));
  const marketDaily = await benchmarkDaily(radar, now);
  const { calendar, vixDaily } = await contextInputs(now);
  // Direction-filter study: the production set again with the market-trend filter off (only READY scans kept).
  const study = marketDaily && radar.marketTrendFilter.enabled;
  if (study) sets.push({ key: STUDY_SET, enabled: radar.enabledStrategies as string[], keep: (x: ReplayScan) => x.classStatus === "READY", override: { marketTrendFilter: { ...radar.marketTrendFilter, enabled: false } } });
  const dailyCtx = new Map<string, DailyContext>();
  const studyRaw: Array<{ trade: SimulatedTrade; t: number; symbol: string; strategyId: string }> = [];
  for (const c of contracts) {
    const id = ids.get(c.spotInstrumentKey!);
    if (!id) continue;
    const hasVolume = c.segment === "STOCK";
    const cache = new Map<string, Bar[]>();
    const bars = {
      entry: await loadBars(id, tfs.entry, hasVolume, now, cache), confirmation: await loadBars(id, tfs.confirmation, hasVolume, now, cache),
      primary: await loadBars(id, tfs.primary, hasVolume, now, cache), daily: await loadBars(id, "day", hasVolume, now, cache),
    };
    if (FUTURES_CONTEXT && INDEX_FUTURES_VOLUME && c.segment === "INDEX") {
      const vol = await nearMonthVolume(c.underlying);
      const ms = (tf: Timeframe) => (tf === "15minute" ? 900_000 : tf === "1hour" ? 3_600_000 : tf === "4hour" ? 14_400_000 : 0);
      if (ms(tfs.entry)) bars.entry = withFuturesVolume(bars.entry, ms(tfs.entry), vol);
    }
    const contextAt = FUTURES_CONTEXT ? await nearMonthContext(c.underlying, c.segment, bars.entry, ENTRY_MINUTES[profile]) : undefined;
    const bySet = scanSymbolSets({ underlying: c.underlying, segment: c.segment, profile, bars, lotSize: c.lotSize, tickSize: c.tickSize || 0.05, radar, configVersion, assumedSpreadPercent: bt.assumedSpreadPercent, eventAt, sets, ...(marketDaily ? { marketDaily } : {}), calendar, ...(vixDaily ? { vixDaily } : {}), ...(contextAt ? { contextAt } : {}) });
    futuresCache.delete(c.underlying); // ~100k futures candles per underlying: reloaded per profile rather than kept
    const scans = bySet.COMBINED;
    if (!scans.length) continue;
    run.symbols.push(c.underlying);
    run.scanCount += scans.length;
    for (const sc of scans) {
      run.dates.add(istDate(sc.t));
      if ((run.latestBySymbol.get(sc.symbol)?.t ?? 0) < sc.t) run.latestBySymbol.set(sc.symbol, sc);
      if (sc.classStatus in run.classCounts) run.classCounts[sc.classStatus as keyof ProfileRun["classCounts"]]++;
      if (sc.direction === "BUY") run.directionCounts.BUY++;
      else if (sc.direction === "SELL") run.directionCounts.SELL++;
      if (sc.signal === "BUY") run.signalCounts.BUY++;
      else if (sc.signal === "SELL") run.signalCounts.SELL++;
      else if (sc.status === "WATCH") run.signalCounts.WATCH++;
      else run.signalCounts.OTHER_NO_TRADE++;
      if (sc.eligibleStrategies.some((x) => x.endsWith(":BUY")) && sc.eligibleStrategies.some((x) => x.endsWith(":SELL"))) run.conflictingScans++;
      for (const code of sc.reasonCodes) run.reasonCodeCounts.set(code, (run.reasonCodeCounts.get(code) ?? 0) + 1);
      if (scansGz) await writeScanLine(scansGz, `${JSON.stringify(sc)}\n`);
    }
    run.period = { from: Math.min(run.period.from, scans[0].t), to: Math.max(run.period.to, scans[scans.length - 1].t) };
    // Day context for market-condition breakdowns: gap vs the previous daily close, and event days.
    for (let k = 1; k < bars.daily.length; k++) {
      const d = istDate(bars.daily[k].time);
      run.dayInfo.set(`${c.underlying}:${d}`, { gapPct: ((bars.daily[k].open - bars.daily[k - 1].close) / bars.daily[k - 1].close) * 100, event: eventDays.has(d) });
    }
    const { recommendations, duplicates } = toRecommendations(scans);
    run.duplicates += duplicates;
    run.recommendations.push(...recommendations);
    const ctx: SeriesContext = seriesContext(bars.entry);
    const opposite = new Map<number, string>();
    for (const s of scans) if (s.signal !== "NO_TRADE") opposite.set(bars.entry[s.barIndex].time, s.signal);
    const cfgFor = (side: string) => ({ radar, maxHoldingBars: bt.maxHoldingBars[profile], exitAtTarget: bt.exitAtTarget, oppositeSignalAt: (t: number) => { const sig = opposite.get(t); return !!sig && sig !== side; } });
    for (const rec of recommendations) {
      const side = rec.scan.signal;
      for (const sc of scenarios) {
        const ex = simulate(rec, ctx, c.lotSize, profile, sc, cfgFor(side));
        if (sc.id === "S00") run.executions.set(rec.id, ex);
        if (ex.trade) run.scenarioTrades.get(sc.id)!.push(ex.trade);
        else run.scenarioUnfilled.set(sc.id, run.scenarioUnfilled.get(sc.id)! + 1);
      }
      const atr = rec.scan.indicators.atr;
      run.stopAtr.set(rec.id, atr && rec.scan.stop !== null ? Math.abs(rec.scan.price - rec.scan.stop) / atr : null);
      if (!run.executions.get(rec.id)?.trade) {
        const hyp = simulate(rec, ctx, c.lotSize, profile, scenarios[1], cfgFor(side));
        run.hypothetical.set(rec.id, hyp.trade);
        const later = bars.entry[Math.min(bars.entry.length - 1, rec.scan.barIndex + (profile === "INTRADAY" ? 8 : profile === "SWING" ? 35 : 10))];
        const mid = (rec.scan.entryMin! + rec.scan.entryMax!) / 2;
        run.subsequentMovePct.set(rec.id, later ? Math.round(((side === "BUY" ? 1 : -1) * (later.close - mid) / mid) * 10_000) / 100 : null);
      }
    }
    if (study) {
      dailyCtx.set(c.underlying, dailyContext(bars.daily, c.underlying));
      for (const rec of toRecommendations(bySet[STUDY_SET] ?? []).recommendations) {
        const ex = simulate(rec, ctx, c.lotSize, profile, scenarios[0], cfgFor(rec.scan.signal));
        if (ex.trade && rec.scan.strategyId) studyRaw.push({ trade: ex.trade, t: rec.scan.t, symbol: c.underlying, strategyId: rec.scan.strategyId });
      }
    }
    // Yield between symbols so live API requests and websockets don't stall.
    await new Promise<void>((resolve) => setImmediate(resolve));
    // WATCH / AVOID / EMERGING: hypothetical market fills on the candidate plan - labelled, never in actual returns.
    const later = (r: Recommendation) => bars.entry[Math.min(bars.entry.length - 1, r.scan.barIndex + (profile === "INTRADAY" ? 8 : profile === "SWING" ? 35 : 10))];
    for (const ep of statusEpisodes(scans, ["WATCH", "AVOID", "EMERGING"])) {
      run.episodes.push(ep);
      const dirSign = ep.scan.direction === "BUY" ? 1 : ep.scan.direction === "SELL" ? -1 : 0;
      const l = later(ep);
      run.episodeMovePct.set(ep.id, dirSign && l ? Math.round(((dirSign * (l.close - ep.scan.price)) / ep.scan.price) * 10_000) / 100 : null);
      run.episodeOutcome.set(ep.id, ep.scan.classStatus === "EMERGING" ? { trade: null, notExecuted: "EMERGING has no trade plan" } : simulate(ep, ctx, c.lotSize, profile, scenarios[1], cfgFor(ep.scan.direction)));
    }
    // Each strategy on its own: READY recommendations on the original plan; WATCH / AVOID episodes counted.
    for (const st of strategies) {
      const own = bySet[st.id] ?? [];
      const agg = run.perStrategy.get(st.id)!;
      const r = toRecommendations(own.filter((x) => x.classStatus === "READY"));
      agg.duplicates += r.duplicates;
      for (const rec of r.recommendations) {
        rec.id = `${st.id}-${rec.id}`;
        agg.recommendations.push(rec);
        const ex = simulate(rec, ctx, c.lotSize, profile, scenarios[0], cfgFor(rec.scan.signal));
        const sideKey = rec.scan.signal;
        agg.issued[sideKey] = (agg.issued[sideKey] ?? 0) + 1;
        if (ex.trade) {
          agg.trades.push(ex.trade);
          const t = ex.trade;
          const atr = rec.scan.indicators.atr;
          // Counterfactual (post-exit, research only): after a stop-out, did price reach T1 within the holding window?
          let post: boolean | null = null;
          if ((t.exitReason === "STOP" || t.exitReason === "AMBIGUOUS_STOP") && t.exitIndex !== undefined && t.fillIndex !== undefined && rec.scan.targets[0] !== undefined) {
            post = false;
            const end = Math.min(bars.entry.length - 1, t.fillIndex + bt.maxHoldingBars[profile] - 1);
            for (let j = t.exitIndex + 1; j <= end; j++) {
              const b = bars.entry[j];
              if (profile === "INTRADAY" && Math.floor((b.time + 19_800_000) / DAY) !== Math.floor((t.entryTime + 19_800_000) / DAY)) break;
              if (t.side === "BUY" ? b.high >= rec.scan.targets[0] : b.low <= rec.scan.targets[0]) { post = true; break; }
            }
          }
          agg.tagged.push({ trade: t, rec, sector: sectorOf(c.underlying) ?? (c.segment === "INDEX" ? "INDEX" : "unclassified"), stopAtr: atr && rec.scan.stop !== null ? Math.abs(rec.scan.price - rec.scan.stop) / atr : null, postStopReachedT1: post });
        } else {
          agg.notExecuted++;
          // Not filled because the market didn't trade the plan = a valid evaluation (untriggered); no data = coverage gap.
          if (/^No (later bar|trade plan|bar after|confirmation bars|later bars)/.test(ex.notExecuted ?? "")) agg.dataUnavailable[sideKey] = (agg.dataUnavailable[sideKey] ?? 0) + 1;
        }
      }
      const eps = statusEpisodes(own, ["WATCH", "AVOID"]);
      agg.watch += eps.filter((e) => e.scan.classStatus === "WATCH").length;
      agg.avoid += eps.filter((e) => e.scan.classStatus === "AVOID").length;
    }
  }
  if (!Number.isFinite(run.period.from)) run.period = { from: now, to: now };
  if (study) run.filterStudy = studyTrades(studyRaw, dailyCtx, dailyContext(marketDaily, radar.marketTrendFilter.benchmark), radar, profile);
  return run;
}

const STUDY_SET = "NO_MARKET_FILTER";

/** Point-in-time filter context (as of the scan) for every study trade. */
function studyTrades(raw: Array<{ trade: SimulatedTrade; t: number; symbol: string; strategyId: string }>, daily: Map<string, DailyContext>, market: DailyContext, radar: RadarConfig, profile: Profile): StudyTrade[] {
  const sectorMembers = new Map<string, string[]>();
  for (const sym of daily.keys()) {
    const sec = sectorOf(sym);
    if (sec) sectorMembers.set(sec, [...(sectorMembers.get(sec) ?? []), sym]);
  }
  return raw.map(({ trade, t, symbol, strategyId }) => {
    const own = daily.get(symbol);
    const sec = sectorOf(symbol);
    const others = sec ? (sectorMembers.get(sec) ?? []).filter((x) => x !== symbol).map((x) => daily.get(x)!) : [];
    const r = own?.returnAt(t) ?? null, m = market.returnAt(t);
    const family = ALL_STRATEGIES.find((x) => x.id === strategyId)?.family;
    const risk = Math.abs(trade.entryPrice - trade.stop) * trade.lotSize * trade.lots;
    return {
      profile, side: trade.side, symbol, strategyId, entryTime: trade.entryTime, netPnl: trade.netPnl, charges: trade.charges, netR: risk > 0 ? trade.netPnl / risk : 0,
      ctx: {
        market: market.trendAt(t), instrument: own?.trendAt(t) ?? null, sector: sec ? sectorDirection(others, t) : null,
        relativeStrength: r === null || m === null ? null : Math.round((r - m) * 100) / 100,
        exempt: !!family && (radar.marketTrendFilter.exemptFamilies ?? []).includes(family),
      },
    };
  });
}

/** Direction-filter comparison table (audit Phase 6). */
export function filterComparisonTable(rows: FilterComparisonRow[]): Table {
  const seg = (r: FilterComparisonRow, k: "TRAIN" | "VALIDATION" | "TEST" | "ALL") => [r.segments[k].trades, r.segments[k].netPnl, r.segments[k].profitFactor, r.segments[k].expectancyR] as Cell[];
  return {
    name: "R Direction filter comparison",
    columns: ["Profile", "Side", "Filter", "All trades", "All net P&L", "All PF", "All exp. R", "Train trades", "Train net", "Train PF", "Train exp. R", "Validation trades", "Validation net", "Validation PF", "Validation exp. R", "Test trades", "Test net", "Test PF", "Test exp. R", "Blocked trades", "Blocked net P&L", "Unknown context (passed)", "Decision", "Reason"],
    rows: rows.map((r) => [r.profile, r.side, r.label, ...seg(r, "ALL"), ...seg(r, "TRAIN"), ...seg(r, "VALIDATION"), ...seg(r, "TEST"), r.blocked.trades, r.blocked.netPnl, r.unknownContext, r.decision, r.reason]),
  };
}

// --- tables -------------------------------------------------------------------------------------------------------------

const r2 = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const pct = (v: number | null | undefined) => (v === null || v === undefined ? null : Math.round(v * 1000) / 10);
const statusOf = (s: Summary) => (s.trades === 0 ? "NO TRADES" : s.netPnl > 0 ? "PROFITABLE" : "LOSS-MAKING");
const nameOf = (id: string | null) => ALL_STRATEGIES.find((s) => s.id === id)?.name ?? id ?? "—";

function executedTrades(run: ProfileRun): SimulatedTrade[] {
  return run.recommendations.map((r) => run.executions.get(r.id)?.trade).filter((t): t is SimulatedTrade => !!t);
}

function tradingDayCutoff(runs: ProfileRun[], days: number): number {
  const dates = [...new Set(runs.flatMap((r) => [...r.dates]))].sort();
  const d = dates[Math.max(0, dates.length - days)];
  return d ? Date.parse(`${d}T00:00:00+05:30`) : 0;
}

/** How every scan was classified (spec §9) - counts per status and the most common reason codes. */
export function classificationTable(runs: ProfileRun[]): Table {
  const statuses = ["READY", "WATCH", "EMERGING", "AVOID", "NO_TRADE", "DATA_UNAVAILABLE"] as const;
  return {
    name: "0 Scan classification",
    columns: ["Profile", "Timeframes", "Period", "Instruments", "Market scans", ...statuses, "BUY direction", "SELL direction", "Unique READY recommendations", "Top reason codes", "Scoring policy"],
    rows: runs.map((r) => {
      const top = [...r.reasonCodeCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => `${k} ${v}`).join(", ");
      return [r.profile, TF_LABEL[r.profile], `${istDate(r.period.from)} → ${istDate(r.period.to)}`, r.symbols.length, r.scanCount, ...statuses.map((st) => r.classCounts[st]),
        r.directionCounts.BUY, r.directionCounts.SELL, r.recommendations.length, top, "v2-renormalize (awarded / measurable points)"];
    }),
  };
}

type Verdict = ReturnType<typeof validate>;

/** Validation of every strategy + direction + profile, each strategy evaluated on its own. */
export function strategyVerdicts(runs: ProfileRun[], rules: ValidationRules): Map<string, Verdict> {
  const out = new Map<string, Verdict>();
  for (const run of runs) for (const [sid, agg] of run.perStrategy) {
    const st = ALL_STRATEGIES.find((x) => x.id === sid)!;
    for (const side of st.sides) out.set(`${run.profile}:${sid}:${side}`, validate(agg.trades.filter((t) => t.side === side), run.period, rules));
  }
  return out;
}

export function buildTables(runs: ProfileRun[], rules: ValidationRules, audit: Table, live: Awaited<ReturnType<typeof getPredictions>> | null) {
  const tables: Table[] = [];
  const allRecs = runs.flatMap((r) => r.recommendations.map((x) => ({ run: r, rec: x })));
  const recById = new Map(allRecs.map((x) => [x.rec.id, x]));
  const verdicts = strategyVerdicts(runs, rules);
  const verdictRecord = (profile: string, sid: string | null, side: string): ReplayVerdictRecord | null => {
    const v = sid ? verdicts.get(`${profile}:${sid}:${side}`) : undefined;
    if (!v) return null;
    return { status: v.status, reasons: v.reasons, trades: v.all.trades, netPnl: v.all.netPnl, profitFactor: v.all.profitFactor, winRate: v.all.winRate, expectancyR: v.all.expectancyR, reliabilityScore: v.reliability, runId: "this run", finishedAt: new Date().toISOString(), period: null };
  };

  // TABLE A - opportunity summary: the latest scan of every instrument + profile, with the validation gate applied.
  const gate = { enabled: true, minimumTrades: 0, minimumProfitFactor: 0, maximumAgeDays: 90, minimumProfitablePeriods: 0, source: "REPLAY_VALIDATION" as const };
  const tA: Cell[][] = [];
  for (const run of runs) {
    for (const sc of [...run.latestBySymbol.values()].sort((a, b) => b.confidence - a.confidence)) {
      const sid = sc.strategyId ?? sc.candidateStrategyId;
      const ev = sc.direction !== "NEUTRAL" && sid ? judgeReplayVerdict(verdictRecord(run.profile, sid, sc.direction), gate, Date.now(), { allowSummaryVerdict: true }) : null;
      const status = sc.classStatus === "READY" && ev ? (ev.passed ? "READY" : ev.verdict === "FAILED" ? "AVOID" : "WATCH") : sc.classStatus;
      const reason = sc.classStatus === "READY" && ev && !ev.passed ? `${ev.verdict === "FAILED" ? "NEGATIVE_HISTORICAL_EXPECTANCY" : "INSUFFICIENT_VALIDATION"}: ${ev.detail}` : sc.reasonCodes.join(", ");
      tA.push([sc.symbol, run.profile, `${istDate(sc.t)} ${istTime(sc.t)}`, sc.direction, status, nameOf(sid), sc.confidence, ev?.reliabilityScore ?? null, sc.entryMin === null ? null : `${sc.entryMin}–${sc.entryMax}`, sc.stop, sc.targets[1] ?? null, reason]);
    }
  }
  tables.push({ name: "A Opportunity summary", columns: ["Instrument", "Profile", "As of (last stored bar)", "BUY/SELL", "Status", "Strategy", "Score", "Historical Reliability", "Entry", "SL", "Target", "Reason"], rows: tA });

  // TABLE 1 - overall summary by period (actual READY trades only)
  const periods: Array<[string, number | null]> = [["Last 7 trading days", 7], ["Last 30 trading days", 30], ["Last 60 trading days", 60], ["Last 90 trading days", 90], ["Last 180 trading days", 180], ["Last 1 year", 250], ["Last 2 years", 500], ["Entire available period", null]];
  const t1: Cell[][] = [];
  for (const run of [...runs, null]) {
    const rs = run ? [run] : runs;
    for (const [label, days] of periods) {
      const cut = days === null ? 0 : tradingDayCutoff(rs, days);
      const recs = rs.flatMap((r) => r.recommendations.filter((x) => x.scan.t >= cut));
      const trades = rs.flatMap((r) => executedTrades(r).filter((t) => t.entryTime >= cut));
      const s = summarize(trades);
      const from = rs.reduce((m, x) => Math.min(m, x.period.from), Infinity);
      t1.push([`${run ? run.profile : "ALL PROFILES"} · ${label}${days === null ? ` (${Number.isFinite(from) ? istDate(Math.max(from, cut)) : "—"} → ${istDate(Math.max(...rs.map((r) => r.period.to)))})` : ""}`,
        new Set(rs.flatMap((r) => r.symbols)).size, new Set(recs.map((x) => x.scan.strategyId)).size, recs.length, recs.filter((x) => x.scan.signal === "BUY").length, recs.filter((x) => x.scan.signal === "SELL").length,
        s.trades, recs.length - s.trades, s.wins, s.losses, s.grossPnl, s.charges, s.netPnl, r2(s.profitFactor), s.maxDrawdown, statusOf(s)]);
    }
  }
  tables.push({ name: "1 Overall summary", columns: ["Period", "Instruments", "Strategies", "Total READY Signals", "BUY Signals", "SELL Signals", "Executed", "Not Executed", "Wins", "Losses", "Gross P&L", "Charges", "Net P&L", "Profit Factor", "Drawdown", "Status"], rows: t1 });

  // TABLE B - all historical suggestions: READY recommendations + WATCH / AVOID episodes that had a plan
  const tB: Cell[][] = [];
  for (const { run, rec } of allRecs) {
    const s = rec.scan;
    const ex = run.executions.get(rec.id);
    tB.push([rec.id, `${istDate(s.t)} ${istTime(s.t)}`, s.symbol, `${s.symbol} FUT (current month, spot proxy)`, nameOf(s.strategyId), TF_LABEL[run.profile], s.direction, "READY", s.confidence, `${s.entryMin}–${s.entryMax}`, s.stop, s.targets[1] ?? null,
      s.supporting.slice(0, 3).join("; ") || s.checksPassed.slice(0, 3).join("; "), ex?.trade ? "EXECUTED" : `NOT EXECUTED: ${ex?.notExecuted ?? "unknown"}`]);
  }
  for (const run of runs) for (const ep of run.episodes.filter((e) => e.scan.classStatus !== "EMERGING")) {
    const s = ep.scan;
    tB.push([ep.id, `${istDate(s.t)} ${istTime(s.t)}`, s.symbol, `${s.symbol} FUT (current month, spot proxy)`, nameOf(s.candidateStrategyId), TF_LABEL[run.profile], s.direction, s.classStatus, s.confidence, s.entryMin === null ? null : `${s.entryMin}–${s.entryMax}`, s.stop, s.targets[1] ?? null,
      s.reasonCodes.join(", "), `NOT TRADED (${s.classStatus}) - outcome hypothetical only`]);
  }
  tables.push({ name: "B All historical suggestions", columns: ["Signal ID", "Date/Time", "Instrument", "Contract", "Strategy", "Timeframe", "Direction", "Original Status", "Confidence", "Entry", "SL", "Target", "Suggestion Reason", "Final Status"], rows: tB });

  // TABLE C - executed trades; TABLE D - profit / loss analysis
  const tC: Cell[][] = [];
  const tD: Cell[][] = [];
  let n = 0;
  for (const { run, rec } of allRecs) {
    const t = run.executions.get(rec.id)?.trade;
    if (!t) continue;
    n++;
    const tid = `T${String(n).padStart(5, "0")}`;
    tC.push([tid, rec.id, t.symbol, nameOf(t.strategyId), t.side, `${istDate(t.entryTime)} ${istTime(t.entryTime)}`, t.entryPrice, `${istDate(t.exitTime)} ${istTime(t.exitTime)}`, t.exitPrice, t.lotSize, t.lots, t.stop, t.target, t.grossPnl, t.charges, t.netPnl, t.holdingBars, t.exitReason, t.netPnl > 0 ? "WIN" : t.netPnl < 0 ? "LOSS" : "BREAK-EVEN"]);
    const why = explainTrade(t, rec, run.stopAtr.get(rec.id) ?? null);
    tD.push([tid, nameOf(t.strategyId), t.side, rec.scan.regime, t.netPnl, `${t.priceMovePct >= 0 ? "+" : ""}${t.priceMovePct}% (best ${t.mfeR}R / worst ${t.maeR}R)`, why.possible, why.observed.join(" | "), why.action]);
  }
  tables.push({ name: "C Executed trades", columns: ["Trade ID", "Signal ID", "Instrument", "Strategy", "Direction", "Entry Time", "Entry Price", "Exit Time", "Exit Price", "Lot Size", "Lots", "Stop-loss", "Target", "Gross P&L", "Charges", "Net P&L", "Holding (bars)", "Exit Reason", "Win/Loss"], rows: tC });
  tables.push({ name: "D Profit-loss analysis", columns: ["Trade ID", "Strategy", "Direction", "Market Regime", "Net P&L", "Observed Price Movement", "Profit/Loss Reason", "Supporting Evidence", "Potential Improvement"], rows: tD });

  // TABLE E - unexecuted suggestions: READY that didn't fill (actual) + WATCH / AVOID (hypothetical, labelled)
  const tE: Cell[][] = [];
  for (const { run, rec } of allRecs.filter(({ run, rec }) => !run.executions.get(rec.id)?.trade)) {
    const h = run.hypothetical.get(rec.id);
    const mv = run.subsequentMovePct.get(rec.id);
    tE.push([rec.id, rec.scan.symbol, rec.scan.direction, nameOf(rec.scan.strategyId), "READY", run.executions.get(rec.id)?.notExecuted ?? "", mv === null || mv === undefined ? "—" : `${mv >= 0 ? "+" : ""}${mv}% in signal direction`, h ? `HYPOTHETICAL market fill: ${h.exitReason}, net ₹${h.netPnl.toFixed(0)}` : "would not have filled either"]);
  }
  for (const run of runs) for (const ep of run.episodes.filter((e) => e.scan.classStatus !== "EMERGING")) {
    const o = run.episodeOutcome.get(ep.id);
    const mv = run.episodeMovePct.get(ep.id);
    tE.push([ep.id, ep.scan.symbol, ep.scan.direction, nameOf(ep.scan.candidateStrategyId), ep.scan.classStatus, `${ep.scan.classStatus} - not actionable: ${ep.scan.reasonCodes.join(", ")}`, mv === null || mv === undefined ? "—" : `${mv >= 0 ? "+" : ""}${mv}% in the candidate direction`,
      o?.trade ? `HYPOTHETICAL: ${o.trade.exitReason}, net ₹${o.trade.netPnl.toFixed(0)}` : `HYPOTHETICAL: no fill (${o?.notExecuted ?? "no plan"})`]);
  }
  tables.push({ name: "E Unexecuted suggestions", columns: ["Signal ID", "Instrument", "Signal", "Strategy", "Original Status", "Reason Not Executed", "Subsequent Movement", "Hypothetical Outcome"], rows: tE });

  // TABLE F - strategy performance: every strategy evaluated on its own
  const tF: Cell[][] = [];
  for (const run of runs) for (const [sid, agg] of run.perStrategy) {
    const st = ALL_STRATEGIES.find((x) => x.id === sid)!;
    for (const side of st.sides) {
      const ts = agg.trades.filter((t) => t.side === side);
      const ready = agg.recommendations.filter((r) => r.scan.signal === side).length;
      const v = verdicts.get(`${run.profile}:${sid}:${side}`)!;
      const s = summarize(ts, { iterations: 300, block: 5 });
      const liveOnly = st.meta?.liveOnlyInputs?.length && ready === 0;
      const status = liveOnly ? "INSUFFICIENT_DATA" : v.status;
      const reason = liveOnly ? `Needs live-only inputs (${st.meta!.liveOnlyInputs!.join(", ")}) with no stored history` : v.reasons.join("; ") || "—";
      tF.push([`${sid} ${st.name} (${run.profile})`, side, st.meta?.stage ?? "PRODUCTION", ready + agg.watch + agg.avoid, ready, agg.watch, agg.avoid, s.trades, s.wins, s.losses, pct(s.winRate), s.netPnl, r2(s.profitFactor), r2(s.expectancyR), s.maxDrawdown, v.reliability, status, reason]);
    }
  }
  tables.push({ name: "F Strategy performance", columns: ["Strategy", "BUY/SELL", "Stage", "Suggestions", "READY", "WATCH", "AVOID", "Executed", "Wins", "Losses", "Win Rate %", "Net P&L", "Profit Factor", "Expectancy (R)", "Drawdown", "Reliability (0-100)", "Validation Status", "Reason"], rows: tF });

  // TABLE G - status effectiveness. Only READY is actual; WATCH / AVOID are HYPOTHETICAL and excluded from returns.
  const tG: Cell[][] = [];
  const readyTrades = runs.flatMap(executedTrades);
  const readyRecs = allRecs.length;
  const rs = summarize(readyTrades);
  tG.push(["READY", readyRecs, rs.trades, rs.wins, rs.losses, readyRecs - rs.trades, rs.netPnl, "ACTUAL simulated trades (original plan, entry zone, charges and slippage)"]);
  for (const st of ["WATCH", "AVOID", "EMERGING"] as const) {
    const eps = runs.flatMap((r) => r.episodes.filter((e) => e.scan.classStatus === st).map((e) => r.episodeOutcome.get(e.id)));
    const ts = eps.map((o) => o?.trade).filter((t): t is SimulatedTrade => !!t);
    const s = summarize(ts, { iterations: 100, block: 5 });
    const interp = st === "EMERGING" ? "HYPOTHETICAL - no trade plan; counted only"
      : s.trades === 0 ? "HYPOTHETICAL - no fills"
      : `HYPOTHETICAL market fills, excluded from returns: ${s.netPnl > 0 ? "would have made money - check whether the status is too strict" : "would have lost money - the status kept these out correctly"}`;
    tG.push([st, eps.length, s.trades, s.wins, s.losses, eps.length - s.trades, s.netPnl, interp]);
  }
  tables.push({ name: "G Status effectiveness", columns: ["Status", "Suggestions", "Simulated Outcomes", "Profitable", "Loss-Making", "Unexecuted", "Net P&L", "Interpretation"], rows: tG });

  // TABLE 7 - scenarios (each scenario overall per profile, plus per strategy-direction)
  const t7: Cell[][] = [];
  for (const run of runs) {
    for (const sc of scenariosFor(run.profile)) {
      const ts = run.scenarioTrades.get(sc.id)!;
      const entry = sc.entry, stop = sc.stop.kind === "ORIGINAL" ? "Original" : sc.stop.kind === "PERCENT" ? `${sc.stop.value}% fixed` : `${sc.stop.value} ATR`;
      const exit = sc.exit.kind === "ORIGINAL" ? `Original (T${2})` : sc.exit.kind === "RR" ? `1:${sc.exit.value}` : sc.exit.kind === "HOLD_BARS" ? `Hold ${sc.exit.value} bars` : sc.exit.kind;
      const s = summarize(ts);
      t7.push([`${run.profile}-${sc.id}`, "ALL", "BOTH", "ALL", TF_LABEL[run.profile], "ALL", entry, stop, `${exit}${sc.charges ? "" : " · no charges"}${sc.slippageBps !== 2 ? ` · ${sc.slippageBps}bps slip` : ""}`, s.trades, pct(s.winRate), r2(s.profitFactor), s.netPnl, s.maxDrawdown, statusOf(s)]);
      for (const [key, g] of groupBy(ts, (t) => `${t.strategyId}:${t.side}`)) {
        const gs = summarize(g, { iterations: 100, block: 5 });
        t7.push([`${run.profile}-${sc.id}-${key}`, nameOf(key.split(":")[0]), key.split(":")[1], "ALL", TF_LABEL[run.profile], "ALL", entry, stop, exit, gs.trades, pct(gs.winRate), r2(gs.profitFactor), gs.netPnl, gs.maxDrawdown, statusOf(gs)]);
      }
    }
    // Market regimes / conditions on the original plan
    const base = executedTrades(run);
    const cond = (label: string, f: (t: SimulatedTrade, r: Recommendation) => boolean) => {
      const g = base.filter((t) => f(t, recById.get(t.recommendationId)!.rec));
      const s = summarize(g, { iterations: 100, block: 5 });
      t7.push([`${run.profile}-MC-${label}`, "ALL", "BOTH", "ALL", TF_LABEL[run.profile], label, "ENTRY_ZONE", "Original", "Original", s.trades, pct(s.winRate), r2(s.profitFactor), s.netPnl, s.maxDrawdown, s.trades === 0 ? "NO TRADES" : statusOf(s)]);
    };
    for (const reg of ["STRONG_BULLISH", "STRONG_BEARISH", "WEAK_BULLISH", "WEAK_BEARISH", "RANGE_BOUND", "UNCERTAIN"]) cond(`Regime ${reg}`, (_t, r) => r.scan.regime === reg);
    cond("High volatility", (_t, r) => r.scan.volatilityRegime === "HIGH_VOLATILITY" || r.scan.volatilityRegime === "VOLATILITY_EXPANSION");
    cond("Low volatility", (_t, r) => r.scan.volatilityRegime === "LOW_VOLATILITY" || r.scan.volatilityRegime === "VOLATILITY_COMPRESSION");
    const day = (r: Recommendation) => run.dayInfo.get(`${r.scan.symbol}:${istDate(r.scan.t)}`);
    cond("Gap-up day (>0.5%)", (_t, r) => (day(r)?.gapPct ?? 0) > 0.5);
    cond("Gap-down day (<-0.5%)", (_t, r) => (day(r)?.gapPct ?? 0) < -0.5);
    cond("Economic event day", (_t, r) => !!day(r)?.event);
    cond("High-volume breakout (RVOL>=2)", (_t, r) => (r.scan.strategyId === "FUT-04" || r.scan.strategyId === "FUT-05") && (r.scan.indicators.rvol ?? 0) >= 2);
    cond("False breakout (breakout stopped out)", (t, r) => (r.scan.strategyId === "FUT-04" || r.scan.strategyId === "FUT-05") && (t.exitReason === "STOP" || t.exitReason === "AMBIGUOUS_STOP"));
    cond("Sudden reversal (>=1R then loss)", (t) => t.mfeR >= 1 && t.netPnl < 0);
    for (const label of ["Expiry session", "Contract rollover", "Low liquidity"]) t7.push([`${run.profile}-MC-${label}`, "ALL", "BOTH", "ALL", TF_LABEL[run.profile], label, "—", "—", "—", null, null, null, null, null, "INSUFFICIENT_DATA"]);
    for (const [slot, g] of groupBy(base, (t) => sessionBucket(t.entryTime))) {
      const s = summarize(g, { iterations: 100, block: 5 });
      t7.push([`${run.profile}-SESSION-${slot}`, "ALL", "BOTH", "ALL", TF_LABEL[run.profile], `Session ${slot}`, "ENTRY_ZONE", "Original", "Original", s.trades, pct(s.winRate), r2(s.profitFactor), s.netPnl, s.maxDrawdown, statusOf(s)]);
    }
  }
  for (const label of ["Entry: 30-second delay", "Entry: 60-second delay", "Entry: 5-minute delay", "Entry: breakout and retest", "Entry: volume confirmation", "Entry: OI confirmation", "Hold: 5 minutes", "Hold: until contract expiry"]) {
    t7.push([`N/A-${label}`, "ALL", "BOTH", "ALL", "—", "ALL", label, "—", "—", null, null, null, null, null, label.includes("OI") || label.includes("expiry") ? "INSUFFICIENT_DATA" : label.includes("delay") || label.includes("5 minutes") ? "INSUFFICIENT_DATA" : "NOT_IMPLEMENTED"]);
  }
  for (const [tf, why] of [["1m with 5m confirmation", "No production profile; 1m history is ~1 week"], ["3m with 15m confirmation", "No production profile; no 3m history"], ["5m with 15m confirmation", "No production profile; 5m history ~2 weeks"], ["30m with 1H confirmation", "No production profile; 30m history for 1 instrument"], ["Daily with weekly confirmation", "No production profile uses daily entries"]]) {
    t7.push([`TF-${tf}`, "ALL", "BOTH", "ALL", tf, "ALL", "—", "—", "—", null, null, null, null, null, `NOT_IMPLEMENTED (${why})`]);
  }
  tables.push({ name: "7 Scenario performance", columns: ["Scenario ID", "Strategy", "Direction", "Instrument", "Timeframe", "Market Regime", "Entry Method", "Stop-loss Method", "Exit Method", "Trades", "Win Rate %", "Profit Factor", "Net P&L", "Drawdown", "Status"], rows: t7 });

  // TABLE 8 - confidence
  const t8: Cell[][] = [];
  for (const b of ["Below 50", "50-59", "60-69", "70-79", "80-89", "90-100"]) {
    const recs = allRecs.filter(({ rec }) => confidenceBucket(rec.scan.confidence) === b);
    const ts = recs.map(({ run, rec }) => run.executions.get(rec.id)?.trade).filter((t): t is SimulatedTrade => !!t);
    const s = summarize(ts, { iterations: 200, block: 5 });
    t8.push([b, recs.length, s.trades, s.wins, s.losses, pct(s.winRate), s.netPnl, r2(s.profitFactor), r2(s.expectancyR), recs.length === 0 ? "NO SIGNALS" : statusOf(s)]);
  }
  tables.push({ name: "8 Confidence performance", columns: ["Confidence Range", "Suggestions", "Executed", "Wins", "Losses", "Win Rate %", "Net P&L", "Profit Factor", "Expectancy (R)", "Status"], rows: t8 });

  // TABLE 9 - monthly
  const t9: Cell[][] = [];
  const allTrades = runs.flatMap(executedTrades);
  for (const [m, g] of [...groupBy(allTrades, (t) => istMonth(t.exitTime))].sort()) {
    const recs = allRecs.filter(({ rec }) => istMonth(rec.scan.t) === m);
    const s = summarize(g, { iterations: 100, block: 5 });
    t9.push([m, recs.filter((x) => x.rec.scan.signal === "BUY").length, recs.filter((x) => x.rec.scan.signal === "SELL").length, s.trades, s.wins, s.losses, s.grossPnl, s.charges, s.netPnl, r2((100 * s.netPnl) / rules.referenceCapital), s.maxDrawdown, statusOf(s)]);
  }
  const quarters: Cell[][] = [];
  for (const [q, g] of [...groupBy(allTrades, (t) => istQuarter(t.exitTime))].sort()) {
    const s = summarize(g, { iterations: 100, block: 5 });
    quarters.push([q, s.trades, s.wins, s.losses, s.grossPnl, s.charges, s.netPnl, r2(s.profitFactor), s.maxDrawdown, statusOf(s)]);
  }
  tables.push({ name: "9b Quarterly performance", columns: ["Quarter", "Executed Trades", "Wins", "Losses", "Gross P&L", "Charges", "Net P&L", "Profit Factor", "Drawdown", "Status"], rows: quarters });
  tables.push({ name: "9 Monthly performance", columns: ["Month", "BUY Signals", "SELL Signals", "Executed Trades", "Wins", "Losses", "Gross P&L", "Charges", "Net P&L", `ROI % (on ₹${rules.referenceCapital / 100_000}L)`, "Drawdown", "Status"], rows: t9 });

  // TABLE H - improvement recommendations, from each strategy's own trades
  const tH: Cell[][] = [];
  for (const run of runs) for (const [sid, agg] of run.perStrategy) {
    const st = ALL_STRATEGIES.find((x) => x.id === sid)!;
    const recMap = new Map(agg.recommendations.map((r) => [r.id, r]));
    for (const side of st.sides) {
      const g = agg.trades.filter((t) => t.side === side);
      const v = verdicts.get(`${run.profile}:${sid}:${side}`)!;
      if (g.length === 0) {
        if (st.meta?.liveOnlyInputs?.length) tH.push([`${sid} ${st.name} (${run.profile})`, side, "Can't be replayed", `Needs ${st.meta.liveOnlyInputs.join(", ")} history - none stored`, "Store the live input daily (OI snapshots are now recorded)", "Replay once 6+ months of the input exist", "MEDIUM", "INSUFFICIENT_DATA"]);
        continue;
      }
      const s = summarize(g, { iterations: 100, block: 5 });
      const losers = g.filter((t) => t.netPnl <= 0);
      const reasons = groupBy(losers.map((t) => explainTrade(t, recMap.get(t.recommendationId)!, null).possible), (x) => x);
      const top = [...reasons].sort((a, b) => b[1].length - a[1].length)[0];
      const reversed = losers.filter((t) => t.mfeR >= 1).length;
      const worstRegime = [...groupBy(g, (t) => recMap.get(t.recommendationId)!.scan.regime)].map(([k, x]) => [k, x.reduce((a, t) => a + t.netPnl, 0)] as const).sort((a, b) => a[1] - b[1])[0];
      const problem = s.netPnl > 0 ? (v.status === "INSUFFICIENT_TRADES" ? "Profitable but too few trades to trust" : "Profitable but not validated on every rule") : top ? top[0] : "Losses without a dominant pattern";
      const change = /reversal/i.test(problem) ? "Protect profits: break-even or trailing stop after 1R; nearer target"
        : /costs/i.test(problem) ? "Require a larger expected move per trade (higher net reward-risk after charges)"
        : /higher-timeframe/i.test(problem) ? "Require the primary timeframe trend to agree with the side"
        : /late entry|tight/i.test(problem) ? "Confirmation / retest entry; stop beyond structure, not inside normal noise"
        : /sideways/i.test(problem) ? "Skip RANGE_BOUND / UNCERTAIN regimes"
        : /volatility/i.test(problem) ? "Skip or size down in HIGH_VOLATILITY / expansion regimes"
        : /gap/i.test(problem) ? "Limit overnight exposure before gap-risk sessions"
        : s.netPnl > 0 ? "Collect more trades; re-check out of sample" : "Revisit the entry conditions";
      tH.push([`${sid} ${st.name} (${run.profile})`, side, problem,
        `${s.trades} trades, net ₹${s.netPnl.toLocaleString("en-IN")}, PF ${r2(s.profitFactor) ?? "n/a"}, reliability ${v.reliability}/100; ${top ? `${top[1].length}/${losers.length} losses: "${top[0]}"` : ""}; ${reversed} losers were 1R+ in profit first; ${s.grossPositiveNetNegative} lost only after costs; worst regime ${worstRegime?.[0]} (₹${Math.round(worstRegime?.[1] ?? 0).toLocaleString("en-IN")})`,
        change, "Predefined variation on the in-sample period only, then one check on the untouched out-of-sample slice", s.netPnl > 0 ? "HIGH (closest to passing)" : Math.abs(s.netPnl) > 300_000 ? "HIGH (largest losses)" : "MEDIUM", v.status]);
    }
  }
  tables.push({ name: "H Improvement recommendations", columns: ["Strategy", "Direction", "Current Problem", "Supporting Evidence", "Proposed Research Change", "Additional Validation Required", "Priority", "Current Status"], rows: tH });

  // Extras: scan counts + stability, capital/risk, cost impact, live record, audit
  const stab: Cell[][] = [];
  for (const run of runs) {
    const recs = run.recommendations;
    const stableFor = (min: number) => recs.filter((r) => r.stableScans * ENTRY_MINUTES[run.profile] >= min).length;
    stab.push([run.profile, run.scanCount, run.signalCounts.BUY, run.signalCounts.SELL, run.signalCounts.WATCH, run.signalCounts.OTHER_NO_TRADE,
      recs.length, run.duplicates, recs.filter((r) => r.nextScan === "GONE").length, recs.filter((r) => r.nextScan === "FLIP").length, recs.filter((r) => r.nextScan === "DOWNGRADED").length, run.conflictingScans,
      stableFor(15), stableFor(30), stableFor(60), stableFor(240)]);
  }
  tables.push({ name: "Scans & stability", columns: ["Profile", "Market scans", "BUY scans", "SELL scans", "WATCH scans", "NO_TRADE scans", "Unique recommendations", "Duplicates (not traded)", "Gone at next scan", "Flipped side at next scan", "Downgraded to WATCH at next scan", "Scans with BUY and SELL strategies both eligible", "Stable >= 15 min", "Stable >= 30 min", "Stable >= 60 min", "Stable >= 4 h"], rows: stab });

  const port: Cell[][] = [];
  for (const run of [...runs, null]) {
    const ts = run ? executedTrades(run) : allTrades;
    for (const capital of [100_000, 200_000, 500_000, 1_000_000]) for (const riskPct of [0.25, 0.5, 1]) for (const dailyLossPct of [1, 2]) for (const maxPositions of [1, 3, 5]) {
      const p = simulatePortfolio(ts, { capital, riskPct, dailyLossPct, maxPositions });
      port.push([run?.profile ?? "ALL", capital, riskPct, dailyLossPct, maxPositions, p.taken, p.rejected.riskTooLarge, p.rejected.maxPositions, p.rejected.dailyLossLimit, p.rejected.capitalExhausted, p.netPnl, p.returnPct, p.maxDrawdown, p.maxDrawdownPct]);
    }
  }
  tables.push({ name: "Capital & risk", columns: ["Profile", "Capital", "Risk %/trade", "Daily loss limit %", "Max positions", "Trades taken", "Rejected: 1 lot risks more than budget", "Rejected: max positions", "Rejected: daily loss limit", "Rejected: capital exhausted", "Net P&L", "Return %", "Max drawdown", "Max drawdown %"], rows: port });

  const costs: Cell[][] = [];
  for (const run of runs) {
    const free = summarize(run.scenarioTrades.get("C01")!);
    const base = summarize(run.scenarioTrades.get("S00")!);
    costs.push([run.profile, free.trades, free.netPnl, base.trades, base.grossPnl, base.charges, base.netPnl, base.netPnl - free.netPnl, base.grossPositiveNetNegative,
      summarize(run.scenarioTrades.get("C02")!).netPnl, summarize(run.scenarioTrades.get("C03")!).netPnl, summarize(run.scenarioTrades.get("C04")!).netPnl, base.exitReasons.STOP ?? 0]);
  }
  tables.push({ name: "Trading costs", columns: ["Profile", "No-cost trades", "No-cost net P&L", "Trades", "Gross P&L (after slippage)", "Charges", "Net P&L", "Lost to costs (vs no-cost)", "Profitable before costs, loss after", "Net @ double slippage", "Net @ 10bps slippage", "Net @ one-bar delay", "Gap/stop exits"], rows: costs });

  if (live) {
    const o = live.summary.overall as Record<string, unknown>;
    tables.push({ name: "Live recorded signals", columns: ["Metric", "Value"], rows: Object.entries(o).map(([k, v]) => [k, typeof v === "number" ? r2(v) : String(v ?? "")]) });
  }
  tables.push(audit);
  return { tables, verdicts };
}

// --- orchestration ------------------------------------------------------------------------------------------------------

/** Runs left RUNNING by a process that ended (killed / crashed) are marked FAILED so they're never mistaken for live work. */
export async function reconcileAbandonedRuns(now = Date.now(), olderThanHours = 6): Promise<number> {
  const r = await prisma.futuresReplayRun.updateMany({ where: { status: "RUNNING", createdAt: { lt: new Date(now - olderThanHours * 3_600_000) } }, data: { status: "FAILED", finishedAt: new Date(now), error: "abandoned: the process ended before the run finished" } });
  return r.count;
}

/** Forward (live, hypothetical) evaluated signals per `${profile}:${strategyId}:${side}` - the paper-trading evidence. */
/**
 * Forward (paper + published) trades per `${profile}:${strategyId}:${side}`, of the strategy's CURRENT version only - a
 * new version starts its forward record from zero. Tracks: radar.validation.paperEvidenceTracks (SIGNAL + RESEARCH by
 * default; RESEARCH rows are the automatic paper trades of strategies that passed history). Every row was issued live
 * at its own timestamp by issueSignals - nothing here is created after the fact.
 */
export async function forwardEvidence(tracks: string[] = ["SIGNAL", "RESEARCH"]): Promise<Map<string, EvalTrade[]>> {
  const out = new Map<string, EvalTrade[]>();
  const versions = new Map(ALL_STRATEGIES.map((s) => [s.id, s.version]));
  const rows = (await prisma.futuresPrediction.findMany({ where: { track: { in: tracks } }, include: { evaluation: true } }))
    .filter((row) => row.strategyVersion === (versions.get(row.strategyId) ?? row.strategyVersion))
    .map(flatten);
  for (const r of rows) {
    if (!r.isFinal || r.lifecycle !== "EVALUATED" || r.netPnl === null || !r.entryAt || !r.exitAt) continue;
    const k = `${r.profile}:${r.strategyId}:${r.direction}`;
    out.set(k, [...(out.get(k) ?? []), { instrument: r.instrument, side: r.direction as "BUY" | "SELL", entryTime: Date.parse(r.entryAt), exitTime: Date.parse(r.exitAt), grossPnl: r.grossPnl ?? 0, charges: r.charges ?? 0, netPnl: r.netPnl, netR: r.netR ?? 0, riskRupees: r.totalRisk ?? 0, outcome: "VALID", exitReason: r.outcome, mfeR: r.mfeR ?? 0, maeR: r.maeR ?? 0, holdingBars: 0, tags: {} }]);
  }
  return out;
}

export function validationRequirements(radar: RadarConfig): ValidationRequirements {
  const v = radar.validation;
  return { version: v.version, minimumTrades: v.minimumTrades, minimumProfitFactor: v.minimumProfitFactor, minimumAvgNetR: v.minimumAvgNetR, minimumExpectancy: v.minimumExpectancy, minimumCoveragePct: v.minimumCoveragePct, maxDrawdownPct: v.maxDrawdownPct, maxConsecutiveLosses: v.maxConsecutiveLosses, minimumProfitableWindowsPct: v.minimumProfitableWindowsPct, requireOutOfSample: v.requireOutOfSample, requirePaperTrading: v.requirePaperTrading, minimumPaperTrades: v.minimumPaperTrades, minimumPaperProfitFactor: v.minimumPaperProfitFactor, referenceCapital: v.referenceCapital, minimumCohortSample: v.minimumCohortSample };
}

/** Every strategy + profile + side's validation record, the audit and the experiments for one finished replay. */
export function strategyIntelligence(runs: ProfileRun[], radar: RadarConfig, bt: BacktestConfig, rules: ValidationRules, forward: Map<string, EvalTrade[]>) {
  const req = validationRequirements(radar);
  const records: IntelRecord[] = [];
  const overallByStrategy = new Map<string, EvalTrade[]>();
  for (const run of runs) for (const [sid, agg] of run.perStrategy) overallByStrategy.set(sid, [...(overallByStrategy.get(sid) ?? []), ...agg.tagged.map((x) => toEvalTrade(x, run.profile))]);
  for (const run of runs) for (const [sid, agg] of run.perStrategy) {
    const st = ALL_STRATEGIES.find((x) => x.id === sid)!;
    const audit = auditTrades(agg.tagged, run.profile, { slippageBps: 2, maxHoldingBars: bt.maxHoldingBars[run.profile], charges: radar.charges, exitAtTarget: bt.exitAtTarget });
    for (const side of st.sides) {
      const fwd = forward.get(`${run.profile}:${sid}:${side}`) ?? [];
      const paper: StrategyMetrics | null = fwd.length ? metricsOf(fwd) : null;
      // Degradation monitor (§29): a rolling window of recent forward trades overrides VALIDATED when it turns bad.
      const degradation = degradationOf(fwd, radar.degradation);
      records.push(intelFor({ profile: run.profile, strategyId: sid, strategyVersion: st.version, sides: st.sides, issued: agg.issued, dataUnavailable: agg.dataUnavailable, tagged: agg.tagged }, side, {
        period: run.period, rules, req, reliability: radar.reliability, enabled: radar.enabledStrategies.includes(sid as never), paper, degradation, overall: overallByStrategy.get(sid) ?? [], audit, instruments: run.symbols.length,
      }));
    }
  }
  const experiments = runs.flatMap((run) => {
    const base = run.scenarioTrades.get("S00") ?? [];
    const purge = run.profile === "INTRADAY" ? DAY : run.profile === "SWING" ? 14 * DAY : 42 * DAY;
    return scenariosFor(run.profile).filter((sc) => sc.id !== "S00").map((sc) => ({ profile: run.profile, scenario: sc, ...experimentOf(base, run.scenarioTrades.get(sc.id) ?? [], run.period, purge) }));
  });
  return { records, experiments };
}

/** Tables for the strategy intelligence (CSV + workbook). */
export function intelligenceTables(records: IntelRecord[], experiments: ReturnType<typeof strategyIntelligence>["experiments"]): Table[] {
  type M = { validTrades: number; wins: number; losses: number; winRate: number | null; grossPnl: number; charges: number; netPnl: number; avgNetR: number | null; netExpectancy: number | null; profitFactor: number | null; maxDrawdown: number; maxConsecutiveLosses: number; breakEvenWinRate: number | null; triggered: number; issued: number | null; ambiguous: number };
  const tJ: Cell[][] = records.map((r) => {
    const m = (r.metrics as { all: M; outOfSample: M; coveragePct: number | null; excludingFillBarTargets: M }).all;
    const x = r.metrics as { outOfSample: M; coveragePct: number | null; excludingFillBarTargets: M };
    const d = (r.checks as { decision: { summary: string } }).decision;
    return [r.strategyId, r.strategyVersion, r.profile, r.side, r.status, r.evidenceStatus, m.issued, m.triggered, m.validTrades, m.wins, m.losses, m.winRate, m.grossPnl, m.charges, m.netPnl, m.avgNetR, m.netExpectancy, m.profitFactor, m.maxDrawdown, m.maxConsecutiveLosses, m.breakEvenWinRate, m.ambiguous, x.outOfSample.validTrades, x.outOfSample.netPnl, x.coveragePct === null ? null : Math.round(x.coveragePct * 10) / 10, `${r.reliability} / ${r.reliabilityMax}${r.reliabilityComplete ? "" : " (incomplete)"}`, x.excludingFillBarTargets.avgNetR, d.summary];
  });
  const tK: Cell[][] = [];
  const seen = new Set<string>();
  for (const r of records) {
    const key = `${r.profile}:${r.strategyId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const a of r.audit as Array<{ check: string; status: string; checked: number; failed: number; detail: string }>) tK.push([`${r.strategyId} ${r.profile}`, a.check, a.status, a.checked, a.failed, a.detail]);
  }
  const tL: Cell[][] = [];
  for (const r of records) {
    const c = r.cohorts as { dimensions: Record<string, Array<{ dimension: string; value: string; trades: number; sufficient: boolean; netPnl: number; avgNetR: number | null; winRate: number | null; profitFactor: number | null }>> };
    for (const rows of Object.values(c.dimensions)) for (const x of rows) tL.push([`${r.strategyId} ${r.profile} ${r.side}`, x.dimension, x.value, x.trades, x.sufficient ? "yes" : "insufficient", x.netPnl, x.avgNetR, x.winRate, x.profitFactor]);
  }
  const tM: Cell[][] = [];
  for (const r of records) for (const f of r.failure as Array<{ category: string; finding: string; metric: string; value: string; comparison: string; sample: number; supported: boolean }>) tM.push([`${r.strategyId} ${r.profile} ${r.side}`, f.category, f.supported ? "SUPPORTED" : "not supported", f.finding, f.metric, f.value, f.comparison, f.sample]);
  const tN: Cell[][] = experiments.map((e) => [e.profile, e.scenario.id, e.scenario.label, e.baseline.train.avgNetR, e.candidate.train.avgNetR, e.baseline.validation.avgNetR, e.candidate.validation.avgNetR, e.baseline.test.avgNetR, e.candidate.test.avgNetR, e.candidate.test.validTrades, e.candidate.test.profitFactor, e.candidate.test.netPnl, e.conclusion]);
  return [
    { name: "J Strategy validation", columns: ["Strategy", "Version", "Profile", "Side", "Validation Status", "Evidence Status", "Signals", "Triggered", "Evaluated", "Wins", "Losses", "Win Rate %", "Gross P&L", "Charges", "Net P&L", "Avg Net R", "Net Expectancy", "Profit Factor", "Max Drawdown", "Max Consecutive Losses", "Break-even Win Rate %", "Ambiguous", "OOS Trades", "OOS Net", "Coverage %", "Reliability", "Avg Net R excl. fill-bar targets", "Summary"], rows: tJ },
    { name: "K Evaluation audit", columns: ["Strategy", "Check", "Status", "Trades checked", "Failed / flagged", "Detail"], rows: tK },
    { name: "L Cohort performance", columns: ["Strategy", "Dimension", "Value", "Trades", "Sample", "Net P&L", "Avg Net R", "Win Rate %", "Profit Factor"], rows: tL },
    { name: "M Failure analysis", columns: ["Strategy", "Category", "Supported", "Finding", "Metric", "Value", "Comparison", "Sample"], rows: tM },
    { name: "N Experiments", columns: ["Profile", "Scenario", "Label", "Train base R", "Train cand R", "Validation base R", "Validation cand R", "Test base R", "Test cand R", "Test trades", "Test PF", "Test net", "Conclusion"], rows: tN },
  ];
}

export async function runReplay(opts: ReplayOptions = {}) {
  void radarConfig; void backtestConfig;
  const now = Date.now();
  LONG_HISTORY = !!opts.longHistory;
  FUTURES_CONTEXT = !!opts.futuresContext;
  INDEX_FUTURES_VOLUME = !!opts.indexFuturesVolume;
  await reconcileAbandonedRuns(now).catch(() => 0);
  const rules: ValidationRules = { ...DEFAULT_RULES, ...opts.rules };
  const radarActive = await getActive<RadarConfig>(RADAR_CONFIG_KEY);
  const radarPayload: RadarConfig = { ...radarActive.payload, ...(opts.radarOverride ?? {}) };
  const bt = (await getActive<BacktestConfig>(BACKTEST_CONFIG_KEY)).payload;
  const runRow = await prisma.futuresReplayRun.create({ data: { status: "RUNNING", params: JSON.parse(JSON.stringify({ ...opts, rules, radarConfigVersion: radarActive.version })), startedAt: new Date() } });
  const outDir = opts.outDir ?? path.resolve("storage/futures-replay", runRow.id);
  try {
    mkdirSync(outDir, { recursive: true });
    const audit = await dataAudit();
    const runs: ProfileRun[] = [];
    const scansGz = createGzip();
    const scansOut = createWriteStream(path.join(outDir, "scans.jsonl.gz"));
    scansGz.pipe(scansOut);
    const scansClosed = new Promise<void>((resolve, reject) => {
      scansOut.on("finish", resolve);
      scansOut.on("error", reject);
      scansGz.on("error", reject);
    });
    for (const profile of opts.profiles ?? PROFILES) {
      const t0 = Date.now();
      const r = await replayProfile(profile, radarPayload, radarActive.version, bt, opts.symbols, now, scansGz);
      runs.push(r);
      logger.info({ profile, scans: r.scanCount, recommendations: r.recommendations.length, seconds: Math.round((Date.now() - t0) / 1000) }, "Futures replay: profile done");
    }
    scansGz.end();
    await scansClosed;
    const live = await getPredictions({ limit: 500 }).catch(() => null);
    const built = buildTables(runs, rules, audit, live);
    const intel = strategyIntelligence(runs, radarPayload, bt, rules, await forwardEvidence(radarPayload.validation.paperEvidenceTracks).catch(() => new Map()));
    const filterRows = compareFilters(runs.flatMap((r) => r.filterStudy), { minTrades: FILTER_STUDY_MIN_TRADES });
    const tables = [classificationTable(runs), ...built.tables, ...intelligenceTables(intel.records, intel.experiments), ...(filterRows.length ? [filterComparisonTable(filterRows)] : [])];
    const { verdicts } = built;

    // Files: every table as CSV, one workbook, the full scan log, a JSON summary.
    for (const t of tables) writeFileSync(path.join(outDir, `${t.name.replace(/[^\w]+/g, "_")}.csv`), toCsv(t));
    writeFileSync(path.join(outDir, "futures-replay-report.xlsx"), toXlsx(tables));
    const summary = {
      runId: runRow.id, generatedAt: new Date().toISOString(), rules,
      profiles: runs.map((r) => ({ profile: r.profile, mode: r.mode, period: { from: new Date(r.period.from).toISOString(), to: new Date(r.period.to).toISOString() }, symbols: r.symbols.length, scans: r.scanCount, recommendations: r.recommendations.length, duplicates: r.duplicates, executed: executedTrades(r).length, original: summarize(executedTrades(r)) })),
      // Per strategy + direction + profile, each strategy on its own - read by the radar's validation gate.
      verdicts: Object.fromEntries([...verdicts].map(([k, v]) => [k, {
        status: v.status, reasons: v.reasons, trades: v.all.trades, netPnl: v.all.netPnl, profitFactor: v.all.profitFactor, winRate: v.all.winRate, expectancyR: v.all.expectancyR,
        reliabilityScore: v.reliability, outOfSample: { trades: v.outOfSample.trades, netPnl: v.outOfSample.netPnl }, profitableWindowsPct: v.profitableWindowsPct,
      }])),
      // Research only - never changes the live filter (an administrator decides on an IMPROVES_OUT_OF_SAMPLE row).
      filterComparison: filterRows.map((r) => ({ profile: r.profile, side: r.side, filter: r.filter, decision: r.decision, reason: r.reason, segments: r.segments, blocked: r.blocked, unknownContext: r.unknownContext })),
    };
    writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(summary, null, 2));

    // DB: every unique recommendation with its final status, kept permanently.
    const rows = runs.flatMap((r) => r.recommendations.map((rec) => {
      const ex = r.executions.get(rec.id);
      return {
        runId: runRow.id, recommendationId: rec.id, profile: r.profile, symbol: rec.scan.symbol, strategyId: rec.scan.strategyId ?? "—", signal: rec.scan.signal,
        scanAt: new Date(rec.scan.t), confidence: rec.scan.confidence, finalStatus: ex?.trade ? "EXECUTED" : "NOT_EXECUTED",
        payload: JSON.parse(JSON.stringify({ scan: rec.scan, duplicates: rec.duplicates, stableScans: rec.stableScans, nextScan: rec.nextScan, execution: ex ?? null, hypothetical: r.hypothetical.get(rec.id) ?? null })),
      };
    }));
    for (let k = 0; k < rows.length; k += 500) await prisma.futuresReplaySignal.createMany({ data: rows.slice(k, k + 500), skipDuplicates: true });
    // Strategy validation records + experiments (versioned, one per run - earlier runs are never modified).
    const json = (x: unknown) => JSON.parse(JSON.stringify(x));
    await prisma.futuresStrategyValidation.createMany({ skipDuplicates: true, data: intel.records.map((r) => ({
      runId: runRow.id, profile: r.profile, strategyId: r.strategyId, strategyVersion: r.strategyVersion, side: r.side, status: r.status, evidenceStatus: r.evidenceStatus,
      validationVersion: radarPayload.validation.version, evaluationVersion: EVALUATION_VERSION, reliabilityVersion: radarPayload.reliability.version,
      reliability: r.reliability, reliabilityMax: r.reliabilityMax, reliabilityComplete: r.reliabilityComplete, components: json(r.components), metrics: json(r.metrics), checks: json(r.checks),
      cohorts: json(r.cohorts), levels: json(r.levels), failure: json(r.failure), excursion: json(r.excursion), exits: json(r.exits), audit: json(r.audit), period: json(r.period),
    })) });
    await prisma.futuresStrategyExperiment.createMany({ skipDuplicates: true, data: intel.experiments.map((e) => ({
      runId: runRow.id, profile: e.profile, scenarioId: e.scenario.id, label: e.scenario.label, config: json(e.scenario), datasetVersion: `${EVALUATION_VERSION}:${runRow.id}`,
      periods: json(e.periods), baseline: json(e.baseline), candidate: json(e.candidate), conclusion: e.conclusion,
    })) });
    await prisma.futuresReplayRun.update({ where: { id: runRow.id }, data: { status: "DONE", finishedAt: new Date(), reportDir: outDir, summary: JSON.parse(JSON.stringify(summary)) } });
    return { runId: runRow.id, outDir, tables, summary };
  } catch (error) {
    await prisma.futuresReplayRun.update({ where: { id: runRow.id }, data: { status: "FAILED", finishedAt: new Date(), error: error instanceof Error ? error.message : String(error) } }).catch(() => undefined);
    throw error;
  }
}
