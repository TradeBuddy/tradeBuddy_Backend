/**
 * Futures strategy failure investigation (research only - changes nothing live).
 *
 * Every strategy is replayed on its own through the production engine with the market-trend and context filters OFF
 * (raw strategy behaviour); each trade is tagged with whether today's production filters would have blocked it, so
 * both the raw and the production subset can be measured. Trades use the baseline plan (entry zone, original stop, T2).
 *
 * Measures, per trade: direction correctness at 1/2/3/5/10 bars and 1/3/5 sessions (before any stop / target),
 * baselines (always-long, market direction, 5-bar momentum), entry characteristics, stop behaviour (bars to stop,
 * target reached after the stop, stop vs winners' MAE, gaps, setup invalidation), profit reversals, market / sector /
 * breadth / VIX context, economic events during the hold, cost components, approximate expiry proximity, raw-candle
 * data quality, block-bootstrap confidence intervals and a filter-threshold sensitivity grid.
 *
 *   npx tsx scripts/futuresInvestigation.ts [SWING,POSITIONAL,INTRADAY]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "../src/config/database.js";
import * as repo from "../src/modules/futures/repositories/futuresInstrument.repository.js";
import { aggregateTo4h, barCloseTime, closedBars, toBars, type Timeframe } from "../src/modules/futures/calculations/candles.js";
import { radarConfigSchema } from "../src/modules/futures/configurations/radar.config.js";
import { backtestConfigSchema } from "../src/modules/futures/configurations/backtest.config.js";
import { PROFILE_TIMEFRAMES, type Profile } from "../src/modules/futures/strategies/types.js";
import type { Bar } from "../src/modules/futures/types/futures.types.js";
import { listContracts } from "../src/modules/futures/services/futuresContracts.service.js";
import { scanSymbolSets, type ReplayScan } from "../src/modules/futures/replay/scanner.js";
import { seriesContext, simulate, toRecommendations, type Scenario, type SimulatedTrade } from "../src/modules/futures/replay/simulate.js";
import { simulatePortfolio } from "../src/modules/futures/replay/analysis.js";
import { marketTrendSeries } from "../src/modules/futures/calculations/regime.js";
import { orderCharges } from "../src/modules/futures/calculations/charges.js";
import { ema } from "../src/modules/futures/indicators/series.js";
import { sectorOf, SECTORS } from "../src/services/sector.service.js";
import { ALL_STRATEGIES } from "../src/modules/futures/strategies/catalog.js";

const DAY = 86_400_000;
const HISTORY_DAYS = 1900;
const HOLDOUT_FROM = Date.parse("2026-08-01T00:00:00+05:30");
/** FUT_STRATEGIES=FUT-01,FUT-02,... overrides the default set (the default is unchanged). */
const STRATEGIES = process.env.FUT_STRATEGIES?.split(",").map((x) => x.trim()).filter(Boolean) ?? ["FUT-01", "FUT-03", "FUT-04", "FUT-05", "FUT-06", "FUT-09", "FUT-10", "FUT-11"];
const BREAKOUT = new Set(["FUT-04", "FUT-05", "FUT-08", "FUT-09", "FUT-11"]);
const now = Date.now();
const base = radarConfigSchema.parse({});
const radar = { ...base, marketTrendFilter: { ...base.marketTrendFilter, enabled: false }, contextFilters: {} };
const bt = backtestConfigSchema.parse({});
const profiles = (process.argv[2]?.split(",") ?? ["SWING", "POSITIONAL", "INTRADAY"]) as Profile[];
const outDir = path.join("storage", "futures-investigation", new Date(now).toISOString().replace(/[:.]/g, "-"));
mkdirSync(outDir, { recursive: true });
const familyOf = new Map(ALL_STRATEGIES.map((s) => [s.id, s.family]));

// --- data ----------------------------------------------------------------------------------------------------------
const cache = new Map<string, Bar[]>();
async function load(id: string, tf: Timeframe, hasVolume: boolean): Promise<Bar[]> {
  const key = tf === "4hour" ? "1hour" : tf;
  const ck = `${id}:${key}`;
  if (!cache.has(ck)) cache.set(ck, closedBars(toBars(await repo.findCandles(id, key, new Date(now - HISTORY_DAYS * DAY), new Date(now)), hasVolume), key as Timeframe, now));
  return tf === "4hour" ? aggregateTo4h(cache.get(ck)!, now) : cache.get(ck)!;
}
const contracts = (await listContracts(now)).filter((c) => c.contractMonth === "CURRENT" && c.spotInstrumentKey);
const ids = new Map((await repo.findIdsByKeys(contracts.map((c) => c.spotInstrumentKey!))).map((r) => [r.instrumentKey, r.id]));
const events = await repo.findHighImpactEvents(new Date(now - HISTORY_DAYS * DAY), new Date(now + DAY));
const windowMs = radar.eventWindowHours * 3_600_000;
const eventAt = (t: number, u: string) => {
  const hit = events.find((e) => Math.abs(new Date(e.startDate).getTime() - t) <= windowMs && (e.marketsAffected.length === 0 || e.marketsAffected.includes("MARKET") || e.marketsAffected.includes(u)));
  return { available: true, blockingEvent: hit ? hit.name : null };
};
const calendar = (await prisma.marketEvent.findMany({ where: { riskLevel: { in: ["HIGH", "MEDIUM"] } }, select: { startDate: true, category: true, name: true, marketsAffected: true } }))
  .map((e) => ({ t: e.startDate.getTime(), cat: String(e.category), name: e.name, markets: e.marketsAffected })).sort((a, b) => a.t - b.t);
const affects = (e: { markets: string[] }, u: string) => e.markets.length === 0 || e.markets.includes("MARKET") || e.markets.includes(u);

const closedIdx = (closes: number[], t: number) => { let lo = 0, hi = closes.length; while (lo < hi) { const m = (lo + hi) >> 1; if (closes[m] <= t) lo = m + 1; else hi = m; } return lo - 1; };
const dailyBy = new Map<string, { bars: Bar[]; close: number[] }>();
for (const c of contracts) {
  const id = ids.get(c.spotInstrumentKey!);
  if (!id || dailyBy.has(c.underlying)) continue;
  const bars = await load(id, "day", c.segment === "STOCK");
  dailyBy.set(c.underlying, { bars, close: bars.map((b) => barCloseTime(b.time, "day")) });
}
const trendOf = (sym: string) => { const d = dailyBy.get(sym); return d ? { ...d, series: marketTrendSeries(d.bars, sym) } : null; };
const nifty = trendOf("NIFTY")!, bank = trendOf("BANKNIFTY");
const vixId = (await repo.findIdsByKeys(["NSE_INDEX|India VIX"]))[0]?.id;
const vix = vixId ? await load(vixId, "day", false) : [];
const vixClose = vix.map((b) => barCloseTime(b.time, "day"));
const ret20 = (sym: string, t: number) => { const d = dailyBy.get(sym); if (!d) return null; const j = closedIdx(d.close, t); return j >= 20 ? d.bars[j].close / d.bars[j - 20].close - 1 : null; };
const sectorRet = (sym: string, t: number) => {
  const sec = sectorOf(sym); if (!sec) return null;
  const xs = (SECTORS[sec] ?? []).filter((m) => m !== sym && !m.includes("NIFTY")).map((m) => ret20(m, t)).filter((x): x is number => x !== null);
  return xs.length >= 3 ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
};
// Breadth: share of stock underlyings closing above their 20-day average at the last closed daily bar.
const stockSyms = contracts.filter((c) => c.segment === "STOCK").map((c) => c.underlying);
const breadthAt = (t: number) => {
  let up = 0, n = 0;
  for (const s of new Set(stockSyms)) {
    const d = dailyBy.get(s); if (!d) continue;
    const j = closedIdx(d.close, t); if (j < 20) continue;
    const avg = d.bars.slice(j - 19, j + 1).reduce((a, b) => a + b.close, 0) / 20;
    n++; if (d.bars[j].close > avg) up++;
  }
  return n ? up / n : null;
};
const lastTuesday = (y: number, m: number) => { const d = new Date(Date.UTC(y, m + 1, 0)); while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() - 1); return d.getTime(); };
const daysToExpiryApprox = (t: number) => { const d = new Date(t + 19_800_000); let e = lastTuesday(d.getUTCFullYear(), d.getUTCMonth()); if (e + DAY <= t + 19_800_000) e = lastTuesday(d.getUTCFullYear(), d.getUTCMonth() + 1); return Math.floor((e + DAY - (t + 19_800_000)) / DAY); };

// --- per-trade record -------------------------------------------------------------------------------------------------
interface Rec {
  profile: Profile; strategy: string; family: string; side: "BUY" | "SELL"; dir: 1 | -1; symbol: string; segment: string; t: number; holdout: boolean; prodBlocked: boolean; prodBlockReason: string;
  trade: SimulatedTrade;
  acc: Record<string, number | null>; // +1 correct, 0 wrong, null unknown
  momentumDir: number; marketDir: number; bankDir: number | null;
  preMoveAtr: number | null; ext: number | null; vwapDistAtr: number | null; barsSinceTrend: number | null; rsi: number | null; adx: number | null; candleAtr: number | null; atrPct: number | null;
  stopAtr: number | null; postStopTarget: boolean | null; setupInvalidBeforeStop: boolean | null;
  secDir: number | null; rs: number | null; breadth: number | null; vixLevel: number | null; vix5: number | null;
  eventsInHold: string[]; dte: number; acrossExpiry: boolean;
  costs: { brokerage: number; stt: number; exchange: number; gst: number; stamp: number; sebi: number; slippage: number };
  /** Loss-attribution extras (appended CSV columns): regime read at the scan, engine score, RVOL, bars from signal to fill. */
  regime: string; volRegime: string; score: number; rvol: number | null; fillDelay: number | null;
}
const recs: Rec[] = [];
const S0: Scenario = { id: "S0", label: "baseline", entry: "ENTRY_ZONE", stop: { kind: "ORIGINAL" }, exit: { kind: "ORIGINAL" }, slippageBps: 2, charges: true };
const stress: Array<[string, Scenario]> = [["slip 4bps", { ...S0, slippageBps: 4 }], ["slip 10bps", { ...S0, slippageBps: 10 }], ["no costs", { ...S0, slippageBps: 0, charges: false }]];
const stressTrades = new Map<string, SimulatedTrade[]>();
const sensitivityRows: Array<{ profile: string; strategy: string; side: string; t: number; vix5: number | null; evHours: number | null; r: number }> = [];

for (const profile of profiles) {
  const tfs = PROFILE_TIMEFRAMES[profile];
  const sets = STRATEGIES.map((id) => ({ key: id, enabled: [id], keep: (x: ReplayScan) => x.classStatus === "READY" }));
  const t0 = Date.now();
  for (const c of contracts) {
    const id = ids.get(c.spotInstrumentKey!);
    if (!id) continue;
    const hasVolume = c.segment === "STOCK";
    const bars = { entry: await load(id, tfs.entry, hasVolume), confirmation: await load(id, tfs.confirmation, hasVolume), primary: await load(id, tfs.primary, hasVolume), daily: await load(id, "day", hasVolume) };
    const bySet = scanSymbolSets({ underlying: c.underlying, segment: c.segment, profile, bars, lotSize: c.lotSize, tickSize: c.tickSize || 0.05, radar, configVersion: null, assumedSpreadPercent: bt.assumedSpreadPercent, eventAt, sets });
    const ctxS = seriesContext(bars.entry);
    const closes = bars.entry.map((b) => b.close);
    const e21 = ema(closes, 21), e50 = ema(closes, 50);
    const dClose = bars.daily.map((b) => barCloseTime(b.time, "day"));
    for (const strategy of STRATEGIES) {
      for (const rec of toRecommendations(bySet[strategy] ?? []).recommendations) {
        const s = rec.scan;
        const side = s.signal as "BUY" | "SELL";
        const dir: 1 | -1 = side === "BUY" ? 1 : -1;
        const cfgSim = { radar, maxHoldingBars: bt.maxHoldingBars[profile], exitAtTarget: bt.exitAtTarget };
        const trade = simulate(rec, ctxS, c.lotSize, profile, S0, cfgSim).trade;
        if (!trade) continue;
        for (const [k, scn] of stress) { const x = simulate(rec, ctxS, c.lotSize, profile, scn, cfgSim).trade; if (x) { const key = `${profile}:${k}`; if (!stressTrades.has(key)) stressTrades.set(key, []); stressTrades.get(key)!.push(x); } }
        const i = s.barIndex, atr = s.indicators.atr ?? null, px = s.price;
        const acc: Rec["acc"] = {};
        for (const k of [1, 2, 3, 5, 10]) acc[`${k}bar`] = i + k < closes.length ? (dir * (closes[i + k] - px) > 0 ? 1 : 0) : null;
        const dj = closedIdx(dClose, s.t);
        for (const k of [1, 3, 5]) { const j = dj + k; acc[`${k}sess`] = j < bars.daily.length && j >= 0 ? (dir * (bars.daily[j].close - px) > 0 ? 1 : 0) : null; }
        const ni = closedIdx(nifty.close, s.t), bi = bank ? closedIdx(bank.close, s.t) : -1;
        const marketDir = ni >= 0 ? nifty.series[ni]?.direction ?? 0 : 0;
        const bankDir = bank && bi >= 0 ? bank.series[bi]?.direction ?? 0 : null;
        let since: number | null = null;
        if (e21[i] !== null && e50[i] !== null) { let k = i; while (k > 0 && e21[k] !== null && e50[k] !== null && dir * (e21[k]! - e50[k]!) > 0) k--; since = i - k; }
        // Stop analysis: after a stop, did price reach the original target within the holding window? did a close cross EMA21 against the trade first?
        let postStopTarget: boolean | null = null, invalid: boolean | null = null;
        if ((trade.exitReason === "STOP" || trade.exitReason === "AMBIGUOUS_STOP") && trade.target !== null && trade.exitIndex !== undefined && trade.fillIndex !== undefined) {
          const end = Math.min(bars.entry.length - 1, trade.fillIndex + bt.maxHoldingBars[profile] - 1);
          postStopTarget = false;
          for (let k = trade.exitIndex + 1; k <= end; k++) if (dir === 1 ? bars.entry[k].high >= trade.target : bars.entry[k].low <= trade.target) { postStopTarget = true; break; }
          invalid = false;
          for (let k = trade.fillIndex; k < trade.exitIndex; k++) if (ctxS.ema21[k] !== null && dir * (bars.entry[k].close - ctxS.ema21[k]!) < 0) { invalid = true; break; }
        }
        const vj = closedIdx(vixClose, s.t);
        const vix5 = vj >= 5 ? (vix[vj].close / vix[vj - 5].close - 1) * 100 : null;
        const evHold = calendar.filter((e) => e.t > trade.entryTime && e.t <= trade.exitTime && affects(e, c.underlying)).map((e) => e.cat);
        const ev24 = calendar.some((e) => e.t > s.t && e.t <= s.t + 24 * 3_600_000 && affects(e, c.underlying));
        const fam = familyOf.get(strategy) ?? "";
        const against = marketDir === -dir && !["REVERSAL", "MEAN_REVERSION"].includes(fam);
        const ctxBlock = profile === "SWING" && side === "SELL" && (ev24 || (vix5 !== null && vix5 > 10));
        const qty = c.lotSize;
        const dirTxt = side === "BUY" ? ["BUY", "SELL"] : ["SELL", "BUY"];
        const eC = orderCharges(dirTxt[0] as "BUY" | "SELL", trade.entryPrice * qty, radar.charges), xC = orderCharges(dirTxt[1] as "BUY" | "SELL", trade.exitPrice * qty, radar.charges);
        const sr = sectorRet(c.underlying, s.t), symR = ret20(c.underlying, s.t), nR = ret20("NIFTY", s.t);
        const dte = daysToExpiryApprox(trade.entryTime);
        recs.push({
          profile, strategy, family: fam, side, dir, symbol: c.underlying, segment: c.segment, t: s.t, holdout: s.t >= HOLDOUT_FROM,
          prodBlocked: against || ctxBlock, prodBlockReason: against ? "market trend" : ctxBlock ? "event/VIX" : "",
          trade, acc,
          momentumDir: i >= 5 ? Math.sign(closes[i] - closes[i - 5]) : 0, marketDir, bankDir,
          preMoveAtr: atr && i >= 5 ? (dir * (closes[i] - closes[i - 5])) / atr : null,
          ext: atr && s.indicators.ema21 ? (dir * (px - s.indicators.ema21)) / atr : null,
          vwapDistAtr: atr && s.indicators.vwap ? (dir * (px - s.indicators.vwap)) / atr : null,
          barsSinceTrend: since, rsi: s.indicators.rsi, adx: s.indicators.adx,
          candleAtr: atr ? (bars.entry[i].high - bars.entry[i].low) / atr : null, atrPct: atr ? (atr / px) * 100 : null,
          stopAtr: atr ? Math.abs(trade.entryPrice - trade.stop) / atr : null, postStopTarget, setupInvalidBeforeStop: invalid,
          secDir: sr === null ? null : Math.sign(sr), rs: symR !== null && nR !== null ? symR - nR : null, breadth: breadthAt(s.t),
          vixLevel: vj >= 0 ? vix[vj].close : null, vix5, eventsInHold: evHold, dte, acrossExpiry: dte * DAY < trade.exitTime - trade.entryTime,
          regime: s.regime, volRegime: s.volatilityRegime, score: s.confidence, rvol: s.indicators.rvol, fillDelay: trade.fillIndex === undefined ? null : trade.fillIndex - s.barIndex,
          costs: { brokerage: eC.brokerage + xC.brokerage, stt: eC.stt + xC.stt, exchange: eC.exchange + xC.exchange, gst: eC.gst + xC.gst, stamp: eC.stampDuty + xC.stampDuty, sebi: eC.sebi + xC.sebi, slippage: (trade.entryPrice + trade.exitPrice) * qty * (S0.slippageBps / 10_000) },
        });
        if (profile === "SWING" && side === "SELL") sensitivityRows.push({ profile, strategy, side, t: s.t, vix5, evHours: (() => { const e = calendar.find((x) => x.t > s.t && affects(x, c.underlying)); return e ? (e.t - s.t) / 3_600_000 : null; })(), r: trade.rMultiple });
      }
    }
  }
  console.log(`${profile}: ${recs.filter((r) => r.profile === profile).length} trades in ${Math.round((Date.now() - t0) / 1000)}s`);
}

// --- helpers -----------------------------------------------------------------------------------------------------------
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const mean = (xs: number[]) => (xs.length ? sum(xs) / xs.length : null);
const median = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const pf = (ts: SimulatedTrade[]) => { const w = sum(ts.map((t) => Math.max(0, t.rMultiple))), l = -sum(ts.map((t) => Math.min(0, t.rMultiple))); return l ? w / l : null; };
const stat = (ts: SimulatedTrade[]) => ({ n: ts.length, win: ts.length ? ts.filter((t) => t.netPnl > 0).length / ts.length : null, pf: pf(ts), avgR: mean(ts.map((t) => t.rMultiple)), net: sum(ts.map((t) => t.netPnl)), gross: sum(ts.map((t) => t.grossPnl)), charges: sum(ts.map((t) => t.charges)) });
const pctOf = (xs: Array<number | null>) => { const v = xs.filter((x): x is number => x !== null); return v.length ? (100 * sum(v)) / v.length : null; };
const f = (v: number | null | undefined, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? "" : v.toFixed(d));
const csv = (rows: Array<Array<string | number | null | undefined>>) => rows.map((r) => r.map((v) => (v === null || v === undefined ? "" : typeof v === "number" ? (Number.isInteger(v) ? v : v.toFixed(3)) : `"${String(v).replace(/"/g, '""')}"`)).join(",")).join("\n");
const write = (name: string, rows: Array<Array<string | number | null | undefined>>) => writeFileSync(path.join(outDir, name), csv(rows));
// Cliff's delta (losers vs winners): -1..1, |d| >= 0.147 small, >= 0.33 medium, >= 0.474 large.
const cliff = (a: number[], b: number[]) => { if (!a.length || !b.length) return null; let gt = 0, lt = 0; const sb = [...b].sort((x, y) => x - y); for (const x of a) { let lo = 0, hi = sb.length; while (lo < hi) { const m = (lo + hi) >> 1; if (sb[m] < x) lo = m + 1; else hi = m; } let eqEnd = lo; while (eqEnd < sb.length && sb[eqEnd] === x) eqEnd++; gt += lo; lt += sb.length - eqEnd; } return (gt - lt) / (a.length * b.length); };
const groups = <T,>(xs: T[], key: (x: T) => string) => { const m = new Map<string, T[]>(); for (const x of xs) { const k = key(x); if (!m.has(k)) m.set(k, []); m.get(k)!.push(x); } return m; };

// --- 2. directional accuracy -----------------------------------------------------------------------------------------------
const H = ["1bar", "2bar", "3bar", "5bar", "10bar", "1sess", "3sess", "5sess"];
const accRows: Array<Array<string | number | null>> = [["style", "strategy", "side", "trades", ...H.map((h) => `acc_${h}_%`), "always_long_5bar_%", "market_dir_5bar_%", "momentum_5bar_%", "PF", "avgR", "net"]];
const dirBase = (rs: Rec[], pick: (r: Rec) => number) => pctOf(rs.map((r) => { const d = pick(r); const a = r.acc["5bar"]; if (a === null || d === 0) return null; return (d === r.dir) === (a === 1) ? 1 : 0; }));
for (const [k, rs] of [...groups(recs, (r) => `${r.profile}|${r.strategy}|${r.side}`)].sort()) {
  const [p, st, sd] = k.split("|"); const s = stat(rs.map((r) => r.trade));
  accRows.push([p, st, sd, rs.length, ...H.map((h) => pctOf(rs.map((r) => r.acc[h]))), dirBase(rs, () => 1), dirBase(rs, (r) => r.marketDir), dirBase(rs, (r) => r.momentumDir), s.pf, s.avgR, s.net]);
}
write("2_directional_accuracy.csv", accRows);
const contractAcc: Array<Array<string | number | null>> = [["style", "strategy", "side", "contract", "trades", "acc_5bar_%", "acc_1sess_%", "net"]];
for (const [k, rs] of [...groups(recs, (r) => `${r.profile}|${r.strategy}|${r.side}|${r.symbol}`)].sort()) contractAcc.push([...k.split("|"), rs.length, pctOf(rs.map((r) => r.acc["5bar"])), pctOf(rs.map((r) => r.acc["1sess"])), sum(rs.map((r) => r.trade.netPnl))]);
write("2b_directional_accuracy_by_contract.csv", contractAcc);

// --- 3. entry timing: winners vs losers -------------------------------------------------------------------------------------
const features: Array<[string, (r: Rec) => number | null]> = [["move before signal (5 bars, ATR)", (r) => r.preMoveAtr], ["distance from EMA21 (ATR)", (r) => r.ext], ["distance from VWAP (ATR, intraday)", (r) => r.vwapDistAtr], ["bars since trend start (EMA21/50)", (r) => r.barsSinceTrend], ["RSI", (r) => r.rsi], ["ADX", (r) => r.adx], ["entry candle size (ATR)", (r) => r.candleAtr], ["ATR % of price", (r) => r.atrPct]];
const entryRows: Array<Array<string | number | null>> = [["style", "side", "feature", "winners_median", "losers_median", "cliffs_delta_losers_vs_winners", "verdict"]];
for (const [k, rs] of groups(recs, (r) => `${r.profile}|${r.side}`)) {
  const W = rs.filter((r) => r.trade.netPnl > 0), L = rs.filter((r) => r.trade.netPnl <= 0);
  for (const [name, g] of features) {
    const w = W.map(g).filter((x): x is number => x !== null), l = L.map(g).filter((x): x is number => x !== null);
    const d = cliff(l, w);
    entryRows.push([...k.split("|"), name, median(w), median(l), d, d === null ? "no data" : Math.abs(d) < 0.147 ? "no meaningful difference" : `${Math.abs(d) < 0.33 ? "small" : Math.abs(d) < 0.474 ? "medium" : "large"} difference (losers ${d > 0 ? "higher" : "lower"})`]);
  }
}
write("3_entry_timing.csv", entryRows);

// --- 4. stops, 5. reversals --------------------------------------------------------------------------------------------------
const stopRows: Array<Array<string | number | null>> = [["style", "side", "stopped_trades", "stop_within_1bar_%", "within_2_%", "within_3_%", "within_5_%", "target_reached_after_stop_%", "gap_through_stop_%", "setup_invalid_before_stop_%", "median_stop_ATR", "winners_p80_MAE_R", "stopped_trades_MAE_inside_winners_p80_%", "net_of_stopped"]];
const revRows: Array<Array<string | number | null>> = [["style", "side", "losers", "reached_0.5R_%", "reached_1R_%", "reached_1.5R_%", "net_lost_after_1R", "T1_hit_%", "T1_not_T2_%", "T2_not_T3_%", "median_bars_to_T1", "median_bars_to_T2", "median_bars_to_T3"]];
for (const [k, rs] of groups(recs, (r) => `${r.profile}|${r.side}`)) {
  const st = rs.filter((r) => r.trade.exitReason === "STOP" || r.trade.exitReason === "AMBIGUOUS_STOP");
  const winMae = rs.filter((r) => r.trade.netPnl > 0).map((r) => r.trade.maeR).sort((a, b) => a - b);
  const p80 = winMae.length ? winMae[Math.floor(winMae.length * 0.8)] : null;
  const within = (n: number) => pctOf(st.map((r) => ((r.trade.barsToStop ?? 99) <= n - 1 ? 1 : 0)));
  stopRows.push([...k.split("|"), st.length, within(1), within(2), within(3), within(5), pctOf(st.map((r) => (r.postStopTarget === null ? null : r.postStopTarget ? 1 : 0))), pctOf(st.map((r) => (r.trade.gapThroughStop ? 1 : 0))), pctOf(st.map((r) => (r.setupInvalidBeforeStop === null ? null : r.setupInvalidBeforeStop ? 1 : 0))), median(st.map((r) => r.stopAtr).filter((x): x is number => x !== null)), p80, p80 === null ? null : pctOf(st.map((r) => (r.trade.maeR <= p80 ? 1 : 0))), sum(st.map((r) => r.trade.netPnl))]);
  const L = rs.filter((r) => r.trade.netPnl <= 0);
  const t = rs.map((r) => r.trade);
  revRows.push([...k.split("|"), L.length, pctOf(L.map((r) => (r.trade.mfeR >= 0.5 ? 1 : 0))), pctOf(L.map((r) => (r.trade.mfeR >= 1 ? 1 : 0))), pctOf(L.map((r) => (r.trade.mfeR >= 1.5 ? 1 : 0))), sum(L.filter((r) => r.trade.mfeR >= 1).map((r) => r.trade.netPnl)),
    pctOf(t.map((x) => (x.barsToT1 != null ? 1 : 0))), pctOf(t.filter((x) => x.barsToT1 != null).map((x) => (x.barsToT2 == null ? 1 : 0))), pctOf(t.filter((x) => x.barsToT2 != null).map((x) => (x.barsToT3 == null ? 1 : 0))),
    median(t.map((x) => x.barsToT1).filter((x): x is number => x != null)), median(t.map((x) => x.barsToT2).filter((x): x is number => x != null)), median(t.map((x) => x.barsToT3).filter((x): x is number => x != null))]);
}
write("4_stop_loss.csv", stopRows);
write("5_profit_reversal_targets.csv", revRows);

// --- 6. market / sector / VIX conditions --------------------------------------------------------------------------------------
const condRows: Array<Array<string | number | null>> = [["style", "side", "condition", "value", "trades", "win_%", "PF", "avgR", "net"]];
const conds: Array<[string, (r: Rec) => string | null]> = [
  ["NIFTY trend vs trade", (r) => (r.marketDir === r.dir ? "with" : r.marketDir === -r.dir ? "against" : "sideways")],
  ["BANKNIFTY trend vs trade", (r) => (r.bankDir === null ? null : r.bankDir === r.dir ? "with" : r.bankDir === -r.dir ? "against" : "sideways")],
  ["Sector 20d vs trade", (r) => (r.secDir === null ? null : r.secDir === r.dir ? "with" : "against")],
  ["Relative strength vs NIFTY", (r) => (r.rs === null ? null : r.dir * r.rs > 0 ? "favourable" : "unfavourable")],
  ["Market breadth", (r) => (r.breadth === null ? null : r.breadth >= 0.6 ? "broad up (>=60%)" : r.breadth <= 0.4 ? "broad down (<=40%)" : "mixed")],
  ["India VIX level", (r) => (r.vixLevel === null ? null : r.vixLevel >= 18 ? ">=18" : r.vixLevel >= 13 ? "13-18" : "<13")],
  ["India VIX 5-day change", (r) => (r.vix5 === null ? null : r.vix5 > 10 ? "rising >10%" : r.vix5 < -10 ? "falling >10%" : "stable")],
  ["Economic event during hold", (r) => (r.eventsInHold.length ? "yes" : "no")],
  ["Approx. days to monthly expiry at entry", (r) => (r.dte <= 2 ? "0-2" : r.dte <= 7 ? "3-7" : "8+")],
  ["Held across approx. expiry", (r) => (r.acrossExpiry ? "yes" : "no")],
];
for (const [k, rs] of groups(recs, (r) => `${r.profile}|${r.side}`)) for (const [name, g] of conds) for (const [v, xs] of [...groups(rs.filter((r) => g(r) !== null), (r) => g(r)!)].sort()) { const s = stat(xs.map((r) => r.trade)); condRows.push([...k.split("|"), name, v, s.n, (s.win ?? 0) * 100, s.pf, s.avgR, s.net]); }
write("6_market_conditions.csv", condRows);
const evRows: Array<Array<string | number | null>> = [["style", "event_category_during_hold", "trades", "win_%", "PF", "avgR", "gap_through_stop_%", "net"]];
for (const [k, rs] of groups(recs.flatMap((r) => r.eventsInHold.map((cat) => ({ r, cat }))), (x) => `${x.r.profile}|${x.cat}`)) { const ts = rs.map((x) => x.r.trade); const s = stat(ts); evRows.push([...k.split("|"), s.n, (s.win ?? 0) * 100, s.pf, s.avgR, pctOf(ts.map((t) => (t.gapThroughStop ? 1 : 0))), s.net]); }
write("8_events.csv", evRows);

// --- 10. costs -----------------------------------------------------------------------------------------------------------------
const costRows: Array<Array<string | number | null>> = [["style", "trades", "gross_before_slippage", "slippage", "brokerage", "exchange", "STT", "GST", "stamp", "SEBI", "net", "profitable_gross_but_losing_net", "net_slip_4bps", "net_slip_10bps", "net_no_costs"]];
for (const p of profiles) {
  const rs = recs.filter((r) => r.profile === p);
  const c = (k: keyof Rec["costs"]) => sum(rs.map((r) => r.costs[k]));
  costRows.push([p, rs.length, sum(rs.map((r) => r.trade.grossPnl)) + c("slippage"), c("slippage"), c("brokerage"), c("exchange"), c("stt"), c("gst"), c("stamp"), c("sebi"), sum(rs.map((r) => r.trade.netPnl)), rs.filter((r) => r.trade.grossPnl > 0 && r.trade.netPnl <= 0).length,
    sum((stressTrades.get(`${p}:slip 4bps`) ?? []).map((t) => t.netPnl)), sum((stressTrades.get(`${p}:slip 10bps`) ?? []).map((t) => t.netPnl)), sum((stressTrades.get(`${p}:no costs`) ?? []).map((t) => t.netPnl))]);
}
write("10_costs.csv", costRows);

// --- 11. engine reconciliation -------------------------------------------------------------------------------------------------
const auditRows: Array<Array<string | number | null>> = [["check", "result", "detail"]];
const dupKeys = groups(recs, (r) => `${r.profile}|${r.strategy}|${r.symbol}|${r.trade.entryTime}`);
auditRows.push(["duplicate executed trades (same style/strategy/contract/entry bar)", [...dupKeys.values()].filter((x) => x.length > 1).length, "should be 0"]);
auditRows.push(["entry before the signal bar closed", recs.filter((r) => r.trade.entryTime < r.t).length, "fill bar open time must be >= scan time"]);
auditRows.push(["target on the fill bar after a mid-bar fill (optimistic)", recs.filter((r) => r.trade.targetOnFillBar).length, "intra-bar order unknown"]);
auditRows.push(["stop and target on the same bar", recs.filter((r) => r.trade.exitReason === "AMBIGUOUS_STOP").length, "resolved as a stop (pessimistic)"]);
auditRows.push(["gap exits at the bar open", recs.filter((r) => r.trade.gapThroughStop).length, "loss beyond the planned stop"]);
const pnlMismatch = recs.filter((r) => Math.abs(r.trade.netPnl - (r.trade.grossPnl - r.trade.charges)) > 0.05).length;
auditRows.push(["net = gross - charges", pnlMismatch, "rows that don't reconcile"]);
auditRows.push(["quantity = current lot size (lot-size history not modelled)", recs.length, "every trade uses today's lot size - historical lot changes are not applied"]);
auditRows.push(["prices", recs.length, "spot candles stand in for futures prices (basis 0, assumed spread) - no historical futures-contract data"]);
write("11_engine_audit.csv", auditRows);

// --- 12. portfolio -------------------------------------------------------------------------------------------------------------
const portRows: Array<Array<string | number | null>> = [["set", "capital", "risk_%", "daily_loss_%", "max_positions", "taken", "rejected_risk_too_large", "rejected_max_positions", "rejected_daily_loss", "rejected_capital", "net", "return_%", "max_drawdown", "max_drawdown_%"]];
const sets: Array<[string, SimulatedTrade[]]> = [
  ["SWING production (filters on)", recs.filter((r) => r.profile === "SWING" && !r.prodBlocked).map((r) => r.trade)],
  ["SWING FUT-01 SELL production", recs.filter((r) => r.profile === "SWING" && r.strategy === "FUT-01" && r.side === "SELL" && !r.prodBlocked).map((r) => r.trade)],
  ["POSITIONAL production", recs.filter((r) => r.profile === "POSITIONAL" && !r.prodBlocked).map((r) => r.trade)],
];
for (const [name, ts] of sets) for (const capital of [200_000, 500_000, 1_000_000, 2_500_000]) {
  const p = simulatePortfolio([...ts].sort((a, b) => a.entryTime - b.entryTime), { capital, riskPct: 0.25, dailyLossPct: 1, maxPositions: 3 });
  portRows.push([name, capital, 0.25, 1, 3, p.taken, p.rejected.riskTooLarge, p.rejected.maxPositions, p.rejected.dailyLossLimit, p.rejected.capitalExhausted, p.netPnl, p.returnPct, p.maxDrawdown, p.maxDrawdownPct]);
}
write("12_portfolio.csv", portRows);

// --- 13. overfitting ---------------------------------------------------------------------------------------------------------
function blockBootstrap(rs: number[], iters = 2000, block = 5) {
  if (rs.length < 10) return null;
  let seed = 12345; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const means: number[] = [], pfs: number[] = [];
  for (let k = 0; k < iters; k++) {
    const s: number[] = [];
    while (s.length < rs.length) { const st = Math.floor(rnd() * (rs.length - block + 1)); s.push(...rs.slice(st, st + block)); }
    s.length = rs.length;
    means.push(sum(s) / s.length);
    const w = sum(s.filter((x) => x > 0)), l = -sum(s.filter((x) => x <= 0)); pfs.push(l ? w / l : 99);
  }
  means.sort((a, b) => a - b); pfs.sort((a, b) => a - b);
  return { meanLo: means[Math.floor(iters * 0.025)], meanHi: means[Math.floor(iters * 0.975)], pfLo: pfs[Math.floor(iters * 0.025)], pfHi: pfs[Math.floor(iters * 0.975)], pNotPositive: means.filter((m) => m <= 0).length / iters };
}
const overRows: Array<Array<string | number | null>> = [["set", "trades", "avgR", "avgR_95%_CI", "PF", "PF_95%_CI", "bootstrap_p(avgR<=0)", "bonferroni_alpha_for_~250_tests", "survives_correction"]];
const TESTS = 250; // experiments run on Jan-Nov 2026 so far (X/F/B variants x style x side), rounded up
for (const [name, rs] of [
  ["SWING FUT-01 SELL production", recs.filter((r) => r.profile === "SWING" && r.strategy === "FUT-01" && r.side === "SELL" && !r.prodBlocked)],
  ["SWING SELL pool production", recs.filter((r) => r.profile === "SWING" && r.side === "SELL" && !r.prodBlocked)],
  ["SWING FUT-09 BUY production", recs.filter((r) => r.profile === "SWING" && r.strategy === "FUT-09" && r.side === "BUY" && !r.prodBlocked)],
  ["SWING all production", recs.filter((r) => r.profile === "SWING" && !r.prodBlocked)],
] as const) {
  const ordered = [...rs].sort((a, b) => a.t - b.t).map((r) => r.trade.rMultiple);
  const b = blockBootstrap(ordered); const s = stat(rs.map((r) => r.trade));
  overRows.push([name, s.n, s.avgR, b ? `${f(b.meanLo, 3)} to ${f(b.meanHi, 3)}` : "", s.pf, b ? `${f(b.pfLo)} to ${f(b.pfHi)}` : "", b?.pNotPositive ?? null, 0.05 / TESTS, b ? (b.pNotPositive < 0.05 / TESTS ? "yes" : "no") : ""]);
}
write("13_overfitting.csv", overRows);
const sensRows: Array<Array<string | number | null>> = [["max_vix_rise_5d_%", "no_event_within_h", "SWING_SELL_trades", "avgR", "PF"]];
for (const vx of [5, 10, 15, 20, null]) for (const eh of [0, 12, 24, 48]) {
  const xs = sensitivityRows.filter((r) => (vx === null || r.vix5 === null || r.vix5 <= vx) && (eh === 0 || r.evHours === null || r.evHours > eh));
  const w = sum(xs.filter((x) => x.r > 0).map((x) => x.r)), l = -sum(xs.filter((x) => x.r <= 0).map((x) => x.r));
  sensRows.push([vx ?? "off", eh || "off", xs.length, mean(xs.map((x) => x.r)), l ? w / l : null]);
}
write("13b_filter_sensitivity.csv", sensRows);

// --- report 1 / 3 / 5 inputs -----------------------------------------------------------------------------------------------------
const losers = recs.filter((r) => r.trade.netPnl < 0);
const totalLoss = -sum(losers.map((r) => r.trade.netPnl));
const cause: Array<[string, string, (r: Rec) => boolean]> = [
  ["Incorrect direction (never 0.25R in favour, stopped)", "MEASURED", (r) => (r.trade.exitReason === "STOP" || r.trade.exitReason === "AMBIGUOUS_STOP") && r.trade.mfeR < 0.25],
  ["Premature stop (stopped, then target reached in the window)", "MEASURED", (r) => r.postStopTarget === true],
  ["Profit reversal (reached 1R, closed at a loss)", "MEASURED", (r) => r.trade.mfeR >= 1],
  ["Overnight gap through the stop", "MEASURED", (r) => r.trade.gapThroughStop],
  ["Transaction costs (gross profit, net loss)", "MEASURED", (r) => r.trade.grossPnl > 0],
  ["Market trend conflict (against NIFTY daily trend)", "ASSOCIATED", (r) => r.marketDir === -r.dir],
  ["Economic event during the hold", "ASSOCIATED", (r) => r.eventsInHold.length > 0],
  ["False breakout (breakout strategy stopped within 3 bars, <0.5R in favour)", "INFERRED", (r) => BREAKOUT.has(r.strategy) && (r.trade.exitReason === "STOP" || r.trade.exitReason === "AMBIGUOUS_STOP") && (r.trade.barsToStop ?? 99) <= 2 && r.trade.mfeR < 0.5],
];
const causeRows: Array<Array<string | number | null>> = [["problem", "evidence", "losing_trades", "share_of_losers_%", "net_loss_associated", "share_of_total_loss_%", "top_strategies"]];
for (const [name, ev, g] of cause) {
  const xs = losers.filter(g); const loss = -sum(xs.map((r) => r.trade.netPnl));
  const top = [...groups(xs, (r) => `${r.profile} ${r.strategy} ${r.side}`)].sort((a, b) => sum(a[1].map((r) => r.trade.netPnl)) - sum(b[1].map((r) => r.trade.netPnl))).slice(0, 3).map(([k]) => k).join("; ");
  causeRows.push([name, ev, xs.length, (100 * xs.length) / losers.length, loss, (100 * loss) / totalLoss, top]);
}
write("R1_root_causes.csv", causeRows);
const conRows: Array<Array<string | number | null>> = [["style", "contract", "segment", "trades", "win_%", "PF", "net", "acc_5bar_%", "events_in_hold_%", "main_failure_pattern"]];
for (const [k, rs] of [...groups(recs, (r) => `${r.profile}|${r.symbol}|${r.segment}`)].sort((a, b) => sum(a[1].map((r) => r.trade.netPnl)) - sum(b[1].map((r) => r.trade.netPnl)))) {
  const s = stat(rs.map((r) => r.trade)); const L = rs.filter((r) => r.trade.netPnl < 0);
  const counts = cause.map(([n, , g]) => [n, L.filter(g).length] as const).sort((a, b) => b[1] - a[1]);
  conRows.push([...k.split("|"), s.n, (s.win ?? 0) * 100, s.pf, s.net, pctOf(rs.map((r) => r.acc["5bar"])), pctOf(rs.map((r) => (r.eventsInHold.length ? 1 : 0))), counts[0] ? `${counts[0][0]} (${counts[0][1]} of ${L.length} losers)` : ""]);
}
write("R3_contracts.csv", conRows);
const prodRows: Array<Array<string | number | null>> = [["style", "strategy", "side", "raw_trades", "raw_PF", "raw_net", "production_trades", "production_PF", "production_avgR", "production_net", "blocked_trades", "blocked_net"]];
for (const [k, rs] of [...groups(recs, (r) => `${r.profile}|${r.strategy}|${r.side}`)].sort()) {
  const raw = stat(rs.map((r) => r.trade)), prod = stat(rs.filter((r) => !r.prodBlocked).map((r) => r.trade)), blk = rs.filter((r) => r.prodBlocked);
  prodRows.push([...k.split("|"), raw.n, raw.pf, raw.net, prod.n, prod.pf, prod.avgR, prod.net, blk.length, sum(blk.map((r) => r.trade.netPnl))]);
}
write("R4_production_filters.csv", prodRows);

// --- data quality (raw, unadjusted candles) ---------------------------------------------------------------------------------------
const dqRows: Array<Array<string | number | null>> = [["contract", "interval", "bars", "ohlc_invalid", "zero_or_missing_volume_stock", "off_grid_timestamps", "short_sessions(<6 hourly bars)", "gaps_>5_trading_days(daily)", "split_like_jumps(>=1.5x)"]];
for (const c of contracts) {
  const id = ids.get(c.spotInstrumentKey!); if (!id) continue;
  for (const iv of ["1hour", "day"]) {
    const raw = await repo.findCandles(id, iv, new Date(now - 400 * DAY), new Date(now));
    const bars = raw.map((r) => ({ t: r.timestamp.getTime(), o: Number(r.open), h: Number(r.high), l: Number(r.low), c: Number(r.close), v: Number(r.volume) }));
    const bad = bars.filter((b) => b.h < Math.max(b.o, b.c) - 1e-9 || b.l > Math.min(b.o, b.c) + 1e-9 || b.l <= 0).length;
    const zeroV = c.segment === "STOCK" ? bars.filter((b) => !(b.v > 0)).length : 0;
    const offGrid = iv === "1hour" ? bars.filter((b) => { const m = new Date(b.t + 19_800_000).getUTCMinutes(); return m !== 15; }).length : 0;
    const perDay = groups(bars, (b) => new Date(b.t + 19_800_000).toISOString().slice(0, 10));
    const shortS = iv === "1hour" ? [...perDay.values()].filter((x) => x.length < 6).length : 0;
    let gaps = 0, jumps = 0;
    if (iv === "day") for (let k = 1; k < bars.length; k++) { if (bars[k].t - bars[k - 1].t > 8 * DAY) gaps++; const r = bars[k - 1].c / bars[k].o; if (r >= 1.5 || r <= 1 / 1.5) jumps++; }
    dqRows.push([c.underlying, iv, bars.length, bad, zeroV, offGrid, shortS, gaps, jumps]);
  }
}
write("1_data_quality.csv", dqRows);

// --- trade-level dump ---------------------------------------------------------------------------------------------------------------
write("trades_investigation.csv", [["style", "strategy", "side", "contract", "entry_time_IST", "holdout", "production_blocked", "block_reason", "entry", "stop", "target", "exit", "exit_reason", "gross", "charges", "net", "R", "mfeR", "maeR", "acc_1bar", "acc_5bar", "acc_1sess", "ext_ATR", "pre_move_ATR", "RSI", "ADX", "stop_ATR", "target_after_stop", "market_dir", "sector_dir", "breadth", "vix", "vix_5d_%", "events_in_hold", "days_to_expiry_approx", "exit_time_IST", "holding_bars", "gap_through_stop", "regime", "volatility_regime", "segment", "family", "candle_ATR", "bars_since_trend", "setup_invalid_before_stop", "vwap_dist_ATR", "rvol", "atr_pct", "score", "fill_delay_bars", "across_expiry", "slippage_cost"],
  ...recs.map((r) => [r.profile, r.strategy, r.side, r.symbol, new Date(r.trade.entryTime + 19_800_000).toISOString().slice(0, 16).replace("T", " "), r.holdout ? "Y" : "N", r.prodBlocked ? "Y" : "N", r.prodBlockReason, r.trade.entryPrice, r.trade.stop, r.trade.target, r.trade.exitPrice, r.trade.exitReason, r.trade.grossPnl, r.trade.charges, r.trade.netPnl, r.trade.rMultiple, r.trade.mfeR, r.trade.maeR, r.acc["1bar"], r.acc["5bar"], r.acc["1sess"], r.ext, r.preMoveAtr, r.rsi, r.adx, r.stopAtr, r.postStopTarget === null ? "" : r.postStopTarget ? "Y" : "N", r.marketDir, r.secDir, r.breadth, r.vixLevel, r.vix5, r.eventsInHold.join("|"), r.dte, new Date(r.trade.exitTime + 19_800_000).toISOString().slice(0, 16).replace("T", " "), r.trade.holdingBars, r.trade.gapThroughStop ? "Y" : "N", r.regime, r.volRegime, r.segment, r.family, r.candleAtr, r.barsSinceTrend, r.setupInvalidBeforeStop === null ? "" : r.setupInvalidBeforeStop ? "Y" : "N", r.vwapDistAtr, r.rvol, r.atrPct, r.score, r.fillDelay, r.acrossExpiry ? "Y" : "N", r.costs.slippage])]);

console.log(`written ${outDir}`);
await prisma.$disconnect();
