/**
 * V5 research (exploratory - Jan-Nov 2026 is spent data; nothing here is a holdout result):
 *   Phase 8  exit variants for FUT-05 / FUT-11 Swing SELL on their ORIGINAL entries, same risk per trade
 *   Phase 9  overnight-gap profile per contract (daily bars): frequency, adverse size, weekday, events, expiry, VIX regime
 *   Phase 10 capital-aware portfolio for 6 capital levels: risk budget, estimated margin, 3 positions, daily 1% and
 *            weekly 2.5% loss limits, one position per correlation group and direction, never a forced lot
 *   Also exports one feature row per Swing / Positional trade for the ML study (features known at entry only).
 *
 *   npx tsx scripts/futuresV5Research.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "../src/config/database.js";
import * as repo from "../src/modules/futures/repositories/futuresInstrument.repository.js";
import { aggregateTo4h, barCloseTime, closedBars, toBars, type Timeframe } from "../src/modules/futures/calculations/candles.js";
import { radarConfigSchema } from "../src/modules/futures/configurations/radar.config.js";
import { backtestConfigSchema } from "../src/modules/futures/configurations/backtest.config.js";
import { paperConfigSchema } from "../src/modules/futures/configurations/paper.config.js";
import { PROFILE_TIMEFRAMES, type Profile } from "../src/modules/futures/strategies/types.js";
import type { Bar } from "../src/modules/futures/types/futures.types.js";
import { listContracts } from "../src/modules/futures/services/futuresContracts.service.js";
import { scanSymbolSets, type ReplayScan } from "../src/modules/futures/replay/scanner.js";
import { seriesContext, simulate, toRecommendations, type Scenario, type SimulatedTrade } from "../src/modules/futures/replay/simulate.js";
import { marketTrendSeries } from "../src/modules/futures/calculations/regime.js";
import { sectorOf, SECTORS } from "../src/services/sector.service.js";
import { ALL_STRATEGIES } from "../src/modules/futures/strategies/catalog.js";

const DAY = 86_400_000;
const now = Date.now();
const base = radarConfigSchema.parse({});
const radar = { ...base, marketTrendFilter: { ...base.marketTrendFilter, enabled: false }, contextFilters: {} };
const bt = backtestConfigSchema.parse({});
const paper = paperConfigSchema.parse({});
/** V5 rule: 0.25% of equity per trade (not the paper-trading default, which may differ). */
const RISK_PCT = 0.25;
const outDir = path.join("storage", "futures-v5-research", new Date(now).toISOString().replace(/[:.]/g, "-"));
mkdirSync(outDir, { recursive: true });
const familyOf = new Map(ALL_STRATEGIES.map((s) => [s.id, s.family]));
const STRATEGIES = ["FUT-01", "FUT-03", "FUT-04", "FUT-05", "FUT-09", "FUT-10", "FUT-11"];
const csv = (rows: Array<Array<string | number | null | undefined>>) => rows.map((r) => r.map((v) => (v === null || v === undefined || (typeof v === "number" && !Number.isFinite(v)) ? "" : typeof v === "number" ? (Number.isInteger(v) ? v : v.toFixed(4)) : `"${String(v).replace(/"/g, '""')}"`)).join(",")).join("\n");
const write = (name: string, rows: Array<Array<string | number | null | undefined>>) => writeFileSync(path.join(outDir, name), csv(rows));
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

const cache = new Map<string, Bar[]>();
async function load(id: string, tf: Timeframe, hasVolume: boolean): Promise<Bar[]> {
  const key = tf === "4hour" ? "1hour" : tf;
  const ck = `${id}:${key}`;
  if (!cache.has(ck)) cache.set(ck, closedBars(toBars(await repo.findCandles(id, key, new Date(now - 1900 * DAY), new Date(now)), hasVolume), key as Timeframe, now));
  return tf === "4hour" ? aggregateTo4h(cache.get(ck)!, now) : cache.get(ck)!;
}
const contracts = (await listContracts(now)).filter((c) => c.contractMonth === "CURRENT" && c.spotInstrumentKey);
const ids = new Map((await repo.findIdsByKeys(contracts.map((c) => c.spotInstrumentKey!))).map((r) => [r.instrumentKey, r.id]));
const events = await repo.findHighImpactEvents(new Date(now - 1900 * DAY), new Date(now + DAY));
const eventAt = (t: number, u: string) => { const hit = events.find((e) => Math.abs(new Date(e.startDate).getTime() - t) <= radar.eventWindowHours * 3_600_000 && (e.marketsAffected.length === 0 || e.marketsAffected.includes("MARKET") || e.marketsAffected.includes(u))); return { available: true, blockingEvent: hit ? hit.name : null }; };
const calendar = (await prisma.marketEvent.findMany({ where: { riskLevel: { in: ["HIGH", "MEDIUM"] } }, select: { startDate: true, marketsAffected: true } })).map((e) => ({ t: e.startDate.getTime(), markets: e.marketsAffected })).sort((a, b) => a.t - b.t);
const affects = (e: { markets: string[] }, u: string) => e.markets.length === 0 || e.markets.includes("MARKET") || e.markets.includes(u);
const closedIdx = (closes: number[], t: number) => { let lo = 0, hi = closes.length; while (lo < hi) { const m = (lo + hi) >> 1; if (closes[m] <= t) lo = m + 1; else hi = m; } return lo - 1; };
const daily = new Map<string, { bars: Bar[]; close: number[] }>();
for (const c of contracts) { const id = ids.get(c.spotInstrumentKey!); if (!id || daily.has(c.underlying)) continue; const bars = await load(id, "day", c.segment === "STOCK"); daily.set(c.underlying, { bars, close: bars.map((b) => barCloseTime(b.time, "day")) }); }
const nifty = daily.get("NIFTY")!; const niftyTrend = marketTrendSeries(nifty.bars, "NIFTY");
const vixId = (await repo.findIdsByKeys(["NSE_INDEX|India VIX"]))[0]?.id;
const vix = vixId ? await load(vixId, "day", false) : []; const vixClose = vix.map((b) => barCloseTime(b.time, "day"));
const stockSyms = [...new Set(contracts.filter((c) => c.segment === "STOCK").map((c) => c.underlying))];
const breadthAt = (t: number) => { let up = 0, n = 0; for (const s of stockSyms) { const d = daily.get(s); if (!d) continue; const j = closedIdx(d.close, t); if (j < 20) continue; const avg = sum(d.bars.slice(j - 19, j + 1).map((b) => b.close)) / 20; n++; if (d.bars[j].close > avg) up++; } return n ? up / n : null; };
const ret20 = (sym: string, t: number) => { const d = daily.get(sym); if (!d) return null; const j = closedIdx(d.close, t); return j >= 20 ? d.bars[j].close / d.bars[j - 20].close - 1 : null; };
const sectorRet = (sym: string, t: number) => { const sec = sectorOf(sym); if (!sec) return null; const xs = (SECTORS[sec] ?? []).filter((m) => m !== sym && !m.includes("NIFTY")).map((m) => ret20(m, t)).filter((x): x is number => x !== null); return xs.length >= 3 ? sum(xs) / xs.length : null; };
const lastTue = (y: number, m: number) => { const d = new Date(Date.UTC(y, m + 1, 0)); while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() - 1); return d.getTime(); };
const dte = (t: number) => { const d = new Date(t + 19_800_000); let e = lastTue(d.getUTCFullYear(), d.getUTCMonth()); if (e + DAY <= t + 19_800_000) e = lastTue(d.getUTCFullYear(), d.getUTCMonth() + 1); return Math.floor((e + DAY - (t + 19_800_000)) / DAY); };

// --- Phase 9: gaps -------------------------------------------------------------------------------------------------------
const gapRows: Array<Array<string | number | null>> = [["contract", "segment", "sessions", "gaps_>0.5%_%", "gaps_>1ATR_%", "median_abs_gap_%", "p95_abs_gap_%", "max_down_gap_%", "max_up_gap_%", "monday_abs_gap_%", "other_days_abs_gap_%", "event_day_abs_gap_%", "no_event_abs_gap_%", "expiry_week_abs_gap_%", "vix>=18_abs_gap_%", "vix<18_abs_gap_%"]];
for (const c of contracts) {
  const d = daily.get(c.underlying); if (!d || d.bars.length < 60) continue;
  const b = d.bars.filter((x) => x.time >= Date.parse("2025-12-01"));
  const rows: Array<{ g: number; atr: number; mon: boolean; ev: boolean; exp: boolean; hv: boolean | null }> = [];
  for (let k = 15; k < b.length; k++) {
    const prev = b[k - 1], cur = b[k];
    const trs = b.slice(k - 14, k).map((x, j, arr) => Math.max(x.high - x.low, j ? Math.abs(x.high - arr[j - 1].close) : 0, j ? Math.abs(x.low - arr[j - 1].close) : 0));
    const atr = sum(trs) / trs.length;
    const open = cur.time, prevClose = prev.time;
    const vj = closedIdx(vixClose, open - 1);
    rows.push({ g: (cur.open - prev.close) / prev.close * 100, atr: atr / prev.close * 100, mon: new Date(cur.time + 19_800_000).getUTCDay() === 1, ev: calendar.some((e) => e.t > prevClose + 6 * 3_600_000 && e.t <= open + 6 * 3_600_000 && affects(e, c.underlying)), exp: dte(cur.time) <= 5, hv: vj >= 0 ? vix[vj].close >= 18 : null });
  }
  const abs = (xs: typeof rows) => (xs.length ? sum(xs.map((x) => Math.abs(x.g))) / xs.length : null);
  const sorted = rows.map((x) => Math.abs(x.g)).sort((a, z) => a - z);
  gapRows.push([c.underlying, c.segment, rows.length, (100 * rows.filter((x) => Math.abs(x.g) > 0.5).length) / rows.length, (100 * rows.filter((x) => Math.abs(x.g) > x.atr).length) / rows.length, sorted[Math.floor(sorted.length / 2)], sorted[Math.floor(sorted.length * 0.95)], Math.min(...rows.map((x) => x.g)), Math.max(...rows.map((x) => x.g)), abs(rows.filter((x) => x.mon)), abs(rows.filter((x) => !x.mon)), abs(rows.filter((x) => x.ev)), abs(rows.filter((x) => !x.ev)), abs(rows.filter((x) => x.exp)), abs(rows.filter((x) => x.hv === true)), abs(rows.filter((x) => x.hv === false))]);
}
write("phase9_gaps_by_contract.csv", gapRows);

// --- trades (Swing + Positional), exit variants, features -----------------------------------------------------------------
const S0: Scenario = { id: "ORIGINAL", label: "Original exit (T2)", entry: "ENTRY_ZONE", stop: { kind: "ORIGINAL" }, exit: { kind: "ORIGINAL" }, slippageBps: 2, charges: true };
const EXITS: Array<[string, Scenario]> = [
  ["Original exit (T2 = 2R)", S0], ["Full exit 1R", { ...S0, exit: { kind: "RR", value: 1 } }], ["Full exit 1.5R", { ...S0, exit: { kind: "RR", value: 1.5 } }], ["Full exit 2R", { ...S0, exit: { kind: "RR", value: 2 } }],
  ["Cost-adjusted break-even after 1R", { ...S0, exit: { kind: "BREAKEVEN_NET" } }], ["ATR trailing after 1R", { ...S0, exit: { kind: "TRAILING" } }], ["Structure trailing after 1R (5 bars)", { ...S0, exit: { kind: "STRUCTURE_TRAIL", value: 5 } }],
  ["Time exit 1 session (7 bars)", { ...S0, exit: { kind: "HOLD_BARS", value: 7 } }], ["Time exit 3 sessions (21 bars)", { ...S0, exit: { kind: "HOLD_BARS", value: 21 } }], ["Early exit: close through EMA21", { ...S0, exit: { kind: "EMA" } }],
];
interface T { profile: Profile; strategy: string; side: "BUY" | "SELL"; symbol: string; segment: string; sector: string | null; lot: number; t: number; prodBlocked: boolean; trade: SimulatedTrade; exits: Map<string, SimulatedTrade>; feat: Record<string, number | null>; ret5: number | null; ret1s: number | null }
const trades: T[] = [];
for (const profile of ["SWING", "POSITIONAL"] as Profile[]) {
  const tfs = PROFILE_TIMEFRAMES[profile];
  const sets = STRATEGIES.map((id) => ({ key: id, enabled: [id], keep: (x: ReplayScan) => x.classStatus === "READY" }));
  for (const c of contracts) {
    const id = ids.get(c.spotInstrumentKey!); if (!id) continue;
    const hv = c.segment === "STOCK";
    const bars = { entry: await load(id, tfs.entry, hv), confirmation: await load(id, tfs.confirmation, hv), primary: await load(id, tfs.primary, hv), daily: await load(id, "day", hv) };
    const bySet = scanSymbolSets({ underlying: c.underlying, segment: c.segment, profile, bars, lotSize: c.lotSize, tickSize: c.tickSize || 0.05, radar, configVersion: null, assumedSpreadPercent: bt.assumedSpreadPercent, eventAt, sets });
    const ctx = seriesContext(bars.entry);
    const dClose = bars.daily.map((b) => barCloseTime(b.time, "day"));
    for (const strategy of STRATEGIES) for (const rec of toRecommendations(bySet[strategy] ?? []).recommendations) {
      const s = rec.scan; const side = s.signal as "BUY" | "SELL"; const dir = side === "BUY" ? 1 : -1;
      const cfgSim = { radar, maxHoldingBars: bt.maxHoldingBars[profile], exitAtTarget: bt.exitAtTarget };
      const trade = simulate(rec, ctx, c.lotSize, profile, S0, cfgSim).trade; if (!trade) continue;
      const exits = new Map<string, SimulatedTrade>();
      if (profile === "SWING" && side === "SELL" && (strategy === "FUT-05" || strategy === "FUT-11")) for (const [name, scn] of EXITS) { const x = simulate(rec, ctx, c.lotSize, profile, scn, cfgSim).trade; if (x) exits.set(name, x); }
      const ni = closedIdx(nifty.close, s.t); const md = ni >= 0 ? niftyTrend[ni]?.direction ?? 0 : 0;
      const vj = closedIdx(vixClose, s.t); const v = vj >= 0 ? vix[vj].close : null; const v5 = vj >= 5 ? (vix[vj].close / vix[vj - 5].close - 1) * 100 : null;
      const ev24 = calendar.some((e) => e.t > s.t && e.t <= s.t + 24 * 3_600_000 && affects(e, c.underlying));
      const fam = familyOf.get(strategy) ?? "";
      const prodBlocked = (md === -dir && !["REVERSAL", "MEAN_REVERSION"].includes(fam)) || (profile === "SWING" && side === "SELL" && (ev24 || (v5 !== null && v5 > 10)));
      const i = s.barIndex, atr = s.indicators.atr, px = s.price, cl = bars.entry.map((b) => b.close);
      const sr = sectorRet(c.underlying, s.t), r20 = ret20(c.underlying, s.t), n20 = ret20("NIFTY", s.t);
      const dj = closedIdx(dClose, s.t);
      trades.push({
        profile, strategy, side, symbol: c.underlying, segment: c.segment, sector: c.segment === "INDEX" ? "INDEX" : sectorOf(c.underlying), lot: c.lotSize, t: s.t, prodBlocked, trade, exits,
        ret5: i + 5 < cl.length ? (cl[i + 5] - px) / px : null, ret1s: dj + 1 < bars.daily.length ? (bars.daily[dj + 1].close - px) / px : null,
        feat: {
          side: dir, ext_atr: atr && s.indicators.ema21 ? (px - s.indicators.ema21) / atr : null, ret5_atr: atr && i >= 5 ? (cl[i] - cl[i - 5]) / atr : null, ret20_atr: atr && i >= 20 ? (cl[i] - cl[i - 20]) / atr : null,
          rsi: s.indicators.rsi, adx: s.indicators.adx, atr_pct: atr ? (atr / px) * 100 : null, rvol: s.indicators.rvol, stop_atr: atr ? Math.abs(trade.entryPrice - trade.stop) / atr : null,
          buy_score: s.buyScore, sell_score: s.sellScore, market_dir: md, vix: v, vix_5d: v5, breadth: breadthAt(s.t), sector_ret20: sr, rs_nifty: r20 !== null && n20 !== null ? r20 - n20 : null,
          event_24h: ev24 ? 1 : 0, dte: dte(s.t), is_index: c.segment === "INDEX" ? 1 : 0, hour_ist: new Date(s.t + 19_800_000).getUTCHours(), weekday: new Date(s.t + 19_800_000).getUTCDay(),
        },
      });
    }
  }
  console.log(`${profile}: ${trades.filter((x) => x.profile === profile).length} trades`);
}

// --- Phase 8: exit table --------------------------------------------------------------------------------------------------
const exitRows: Array<Array<string | number | null>> = [["strategy", "exit", "trades", "win_%", "PF", "avgR", "net", "maxDD_R", "median_MFE_R", "median_MAE_R", "reached_1R_then_lost_%", "target_before_stop_%", "median_hold_bars", "spent_data_note"]];
for (const strategy of ["FUT-05", "FUT-11"]) for (const [name] of EXITS) {
  const ts = trades.filter((x) => x.strategy === strategy && x.exits.has(name)).sort((a, b) => a.t - b.t).map((x) => x.exits.get(name)!);
  if (!ts.length) continue;
  const rs = ts.map((t) => t.rMultiple); const w = sum(rs.filter((r) => r > 0)), l = -sum(rs.filter((r) => r <= 0));
  let eq = 0, pk = 0, dd = 0; for (const r of rs) { eq += r; pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq); }
  const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  exitRows.push([`${strategy} SWING SELL`, name, ts.length, (100 * rs.filter((r) => r > 0).length) / rs.length, l ? w / l : null, sum(rs) / rs.length, sum(ts.map((t) => t.netPnl)), dd, med(ts.map((t) => t.mfeR)), med(ts.map((t) => t.maeR)), (100 * ts.filter((t) => t.mfeR >= 1 && t.netPnl < 0).length) / ts.length, (100 * ts.filter((t) => t.exitReason === "TARGET").length) / ts.length, med(ts.map((t) => t.holdingBars)), "exploratory - Jan-Nov 2026 is spent data"]);
}
write("phase8_exits_FUT05_FUT11_swing_sell.csv", exitRows);

// --- Phase 10: capital-aware portfolio -----------------------------------------------------------------------------------------
function portfolio(ts: T[], capital: number) {
  const sorted = [...ts].sort((a, b) => a.trade.entryTime - b.trade.entryTime);
  let equity = capital, peak = capital, maxDd = 0, eligible = 0, taken = 0, peakMargin = 0;
  const open: Array<{ exit: number; pnl: number; margin: number; group: string; side: string }> = [];
  const lossBy = (key: (t: number) => string) => { const m = new Map<string, number>(); return { add: (t: number, v: number) => m.set(key(t), (m.get(key(t)) ?? 0) + v), get: (t: number) => m.get(key(t)) ?? 0 }; };
  const day = lossBy((t) => new Date(t + 19_800_000).toISOString().slice(0, 10));
  const week = lossBy((t) => { const d = new Date(t + 19_800_000); const monday = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY); return monday.toISOString().slice(0, 10); });
  const rej = { risk: 0, margin: 0, positions: 0, correlated: 0, daily: 0, weekly: 0 };
  const settle = (upTo: number) => { open.sort((a, b) => a.exit - b.exit); while (open.length && open[0].exit <= upTo) { const o = open.shift()!; equity += o.pnl; if (o.pnl < 0) { day.add(o.exit, -o.pnl); week.add(o.exit, -o.pnl); } peak = Math.max(peak, equity); maxDd = Math.max(maxDd, peak - equity); } };
  for (const x of sorted) {
    const t = x.trade; settle(t.entryTime);
    const riskPerLot = Math.abs(t.entryPrice - t.stop) * t.lotSize + t.charges / t.lots;
    const lots = Math.floor((equity * RISK_PCT) / 100 / riskPerLot);
    if (lots < 1) { rej.risk++; continue; }
    eligible++;
    if (open.length >= paper.maximumOpenPositions) { rej.positions++; continue; }
    if (day.get(t.entryTime) >= (equity * paper.maximumDailyLossPct) / 100) { rej.daily++; continue; }
    if (week.get(t.entryTime) >= (equity * paper.maximumWeeklyLossPct) / 100) { rej.weekly++; continue; }
    const group = x.segment === "INDEX" ? "INDEX" : x.sector ?? x.symbol;
    if (open.some((o) => o.group === group && o.side === x.side)) { rej.correlated++; continue; }
    const margin = (t.entryPrice * t.lotSize * lots * paper.marginPercent[x.segment as "INDEX" | "STOCK"]) / 100;
    const used = sum(open.map((o) => o.margin));
    if (used + margin > (equity * paper.maximumMarginUtilisationPct) / 100) { rej.margin++; continue; }
    taken++; peakMargin = Math.max(peakMargin, used + margin);
    open.push({ exit: t.exitTime, pnl: (t.netPnl / t.lots) * lots, margin, group, side: x.side });
  }
  settle(Number.MAX_SAFE_INTEGER);
  return { eligible, taken, rej, net: equity - capital, ret: ((equity - capital) / capital) * 100, dd: maxDd, ddPct: (maxDd / capital) * 100, peakMargin };
}
const portRows: Array<Array<string | number | null>> = [["set", "capital", "signals", "affordable(>=1 lot)", "executed", "rejected_risk", "rejected_margin", "rejected_positions", "rejected_correlated", "rejected_daily_loss", "rejected_weekly_loss", "net", "return_%", "max_drawdown", "max_drawdown_%", "peak_margin_used"]];
const sets: Array<[string, T[]]> = [
  ["SWING production (live filters)", trades.filter((x) => x.profile === "SWING" && !x.prodBlocked)],
  ["SWING research focus (FUT-01/09 SELL, FUT-11 BUY)", trades.filter((x) => x.profile === "SWING" && !x.prodBlocked && ((x.side === "SELL" && ["FUT-01", "FUT-09"].includes(x.strategy)) || (x.side === "BUY" && x.strategy === "FUT-11")))],
  ["POSITIONAL production (live filters)", trades.filter((x) => x.profile === "POSITIONAL" && !x.prodBlocked)],
];
for (const [name, ts] of sets) for (const capital of [200_000, 500_000, 1_000_000, 2_500_000, 5_000_000, 10_000_000]) {
  const p = portfolio(ts, capital);
  portRows.push([name, capital, ts.length, p.eligible + p.rej.risk - p.rej.risk, p.taken, p.rej.risk, p.rej.margin, p.rej.positions, p.rej.correlated, p.rej.daily, p.rej.weekly, p.net, p.ret, p.dd, p.ddPct, p.peakMargin]);
}
write("phase10_portfolio.csv", portRows);
// Affordability by contract: 1-lot loss at stop (median) vs the capital needed at 0.25% risk.
const affRows: Array<Array<string | number | null>> = [["contract", "segment", "lot_size", "median_1lot_loss_at_stop", "capital_needed_at_0.25%", "affordable_at_10L", "affordable_at_25L"]];
for (const [sym, xs] of [...new Map<string, T[]>(trades.filter((x) => x.profile === "SWING").reduce((m, x) => m.set(x.symbol, [...(m.get(x.symbol) ?? []), x]), new Map())).entries()].sort()) {
  const losses = xs.map((x) => Math.abs(x.trade.entryPrice - x.trade.stop) * x.trade.lotSize + x.trade.charges).sort((a, b) => a - b);
  const m = losses[Math.floor(losses.length / 2)];
  affRows.push([sym, xs[0].segment, xs[0].lot, m, m / 0.0025, m <= 2500 ? "yes" : "no", m <= 6250 ? "yes" : "no"]);
}
write("phase10_affordability_by_contract.csv", affRows);

// --- ML feature export (Phase 7) ---------------------------------------------------------------------------------------------
const featKeys = Object.keys(trades[0]?.feat ?? {});
write("ml_features.csv", [["t", "profile", "strategy", "symbol", "prod_blocked", ...featKeys, "y_dir5", "y_dir1s", "y_win", "y_R", "y_mfeR", "y_maeR", "net"],
  ...trades.map((x) => [x.t, x.profile, x.strategy, x.symbol, x.prodBlocked ? 1 : 0, ...featKeys.map((k) => x.feat[k]), x.ret5 === null ? null : x.ret5 > 0 ? 1 : 0, x.ret1s === null ? null : x.ret1s > 0 ? 1 : 0, x.trade.netPnl > 0 ? 1 : 0, x.trade.rMultiple, x.trade.mfeR, x.trade.maeR, x.trade.netPnl])]);
console.log(`written ${outDir}`);
await prisma.$disconnect();
