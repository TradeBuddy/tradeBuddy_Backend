/**
 * V6 scenario backtests (Jan-Nov 2026 = SPENT data: every number here is exploratory / descriptive, none is an
 * independent test). Production engine with the live market-trend and context filters, one lot, full costs.
 *
 *   A all enabled strategies (combined)     B previous nine (combined)       C exact live rules
 *   D research candidates only               G + economic-event filter        H regime-based strategy selection (hypothesis)
 *   J optimised exits (FUT-05/11 SELL 1-session time exit)                  L capital-aware portfolio
 *   cost stress at 100 / 125 / 150 % of charges + slippage; monthly table with regime; April-August loss investigation
 *   (E/F fundamentals & news, I ML, K validated combination are reported from their own studies / as not available)
 *
 *   npx tsx scripts/futuresScenarios.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "../src/config/database.js";
import * as repo from "../src/modules/futures/repositories/futuresInstrument.repository.js";
import { aggregateTo4h, barCloseTime, closedBars, toBars, type Timeframe } from "../src/modules/futures/calculations/candles.js";
import { permissionFor, radarConfigSchema, type RadarConfig } from "../src/modules/futures/configurations/radar.config.js";
import { backtestConfigSchema } from "../src/modules/futures/configurations/backtest.config.js";
import { PROFILE_TIMEFRAMES, type Profile } from "../src/modules/futures/strategies/types.js";
import type { Bar } from "../src/modules/futures/types/futures.types.js";
import { listContracts } from "../src/modules/futures/services/futuresContracts.service.js";
import { scanSymbolSets, type ReplayScan } from "../src/modules/futures/replay/scanner.js";
import { seriesContext, simulate, toRecommendations, type Scenario, type SimulatedTrade } from "../src/modules/futures/replay/simulate.js";
import { marketRegime, marketTrendSeries } from "../src/modules/futures/calculations/regime.js";
import { sectorOf } from "../src/services/sector.service.js";
import { ALL_STRATEGIES } from "../src/modules/futures/strategies/catalog.js";

const DAY = 86_400_000;
const now = Date.now();
const live = radarConfigSchema.parse({});
const bt = backtestConfigSchema.parse({});
const ALL = live.enabledStrategies as string[];
const NINE = ["FUT-01", "FUT-02", "FUT-03", "FUT-04", "FUT-05", "FUT-06", "FUT-09", "FUT-10", "FUT-11"];
const RESEARCH = new Set(["SWING:FUT-01:SELL", "SWING:FUT-05:SELL", "SWING:FUT-11:BUY", "SWING:FUT-09:BUY", "SWING:FUT-09:SELL"]);
const familyOf = new Map(ALL_STRATEGIES.map((s) => [s.id, s.family]));
const outDir = path.join("storage", "futures-scenarios", new Date(now).toISOString().replace(/[:.]/g, "-"));
mkdirSync(outDir, { recursive: true });
const csv = (rows: Array<Array<string | number | null | undefined>>) => rows.map((r) => r.map((v) => (v === null || v === undefined || (typeof v === "number" && !Number.isFinite(v)) ? "" : typeof v === "number" ? (Number.isInteger(v) ? v : v.toFixed(3)) : `"${String(v).replace(/"/g, '""')}"`)).join(",")).join("\n");
const write = (n: string, rows: Array<Array<string | number | null | undefined>>) => writeFileSync(path.join(outDir, n), csv(rows));
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

// --- data -----------------------------------------------------------------------------------------------------------
const cache = new Map<string, Bar[]>();
async function load(id: string, tf: Timeframe, hv: boolean): Promise<Bar[]> {
  const key = tf === "4hour" ? "1hour" : tf; const ck = `${id}:${key}`;
  if (!cache.has(ck)) cache.set(ck, closedBars(toBars(await repo.findCandles(id, key, new Date(now - 1900 * DAY), new Date(now)), hv), key as Timeframe, now));
  return tf === "4hour" ? aggregateTo4h(cache.get(ck)!, now) : cache.get(ck)!;
}
const contracts = (await listContracts(now)).filter((c) => c.contractMonth === "CURRENT" && c.spotInstrumentKey);
const ids = new Map((await repo.findIdsByKeys(contracts.map((c) => c.spotInstrumentKey!))).map((r) => [r.instrumentKey, r.id]));
const events = await repo.findHighImpactEvents(new Date(now - 1900 * DAY), new Date(now + DAY));
const eventAt = (t: number, u: string) => { const hit = events.find((e) => Math.abs(new Date(e.startDate).getTime() - t) <= live.eventWindowHours * 3_600_000 && (e.marketsAffected.length === 0 || e.marketsAffected.includes("MARKET") || e.marketsAffected.includes(u))); return { available: true, blockingEvent: hit ? hit.name : null }; };
const calendar = (await prisma.marketEvent.findMany({ where: { riskLevel: { in: ["HIGH", "MEDIUM"] } }, select: { name: true, startDate: true, marketsAffected: true } })).map((e) => ({ t: e.startDate.getTime(), name: e.name, markets: e.marketsAffected })).sort((a, b) => a.t - b.t);
const affects = (e: { markets: string[] }, u: string) => e.markets.length === 0 || e.markets.includes("MARKET") || e.markets.includes(u);
const closedIdx = (c: number[], t: number) => { let lo = 0, hi = c.length; while (lo < hi) { const m = (lo + hi) >> 1; if (c[m] <= t) lo = m + 1; else hi = m; } return lo - 1; };
const daily = new Map<string, { bars: Bar[]; close: number[] }>();
for (const c of contracts) { const id = ids.get(c.spotInstrumentKey!); if (!id || daily.has(c.underlying)) continue; const bars = await load(id, "day", c.segment === "STOCK"); daily.set(c.underlying, { bars, close: bars.map((b) => barCloseTime(b.time, "day")) }); }
const nifty = daily.get("NIFTY")!; const niftyTrend = marketTrendSeries(nifty.bars, "NIFTY");
const vixId = (await repo.findIdsByKeys(["NSE_INDEX|India VIX"]))[0]?.id;
const vix = vixId ? await load(vixId, "day", false) : []; const vixClose = vix.map((b) => barCloseTime(b.time, "day"));
const stocks = [...new Set(contracts.filter((c) => c.segment === "STOCK").map((c) => c.underlying))];
const regimeCache = new Map<string, ReturnType<typeof marketRegime>>();
function regimeAt(t: number) {
  const ni = closedIdx(nifty.close, t); const key = String(ni);
  if (regimeCache.has(key)) return regimeCache.get(key)!;
  let up = 0, n = 0;
  for (const s of stocks) { const d = daily.get(s); if (!d) continue; const j = closedIdx(d.close, t); if (j < 20) continue; const avg = sum(d.bars.slice(j - 19, j + 1).map((b) => b.close)) / 20; n++; if (d.bars[j].close > avg) up++; }
  const vj = closedIdx(vixClose, t);
  const r = marketRegime({ trendSeries: niftyTrend.slice(0, ni + 1), vixDaily: vix.slice(0, vj + 1), breadth: n >= 10 ? up / n : null });
  regimeCache.set(key, r); return r;
}

// --- scan -------------------------------------------------------------------------------------------------------------
interface T { profile: Profile; set: string; strategy: string; side: "BUY" | "SELL"; symbol: string; segment: string; sector: string | null; t: number; regime: string; vix: number | null; breadth: number | null; ev24: boolean; trade: SimulatedTrade; cost125: SimulatedTrade | null; cost150: SimulatedTrade | null; timeExit: SimulatedTrade | null; acc5: number | null }
const out: T[] = [];
const S0: Scenario = { id: "S0", label: "baseline", entry: "ENTRY_ZONE", stop: { kind: "ORIGINAL" }, exit: { kind: "ORIGINAL" }, slippageBps: 2, charges: true };
const scaled = (k: number): RadarConfig => ({ ...live, charges: { ...live.charges, brokeragePerOrder: live.charges.brokeragePerOrder * k, sttSellPercent: live.charges.sttSellPercent * k, exchangeTxnPercent: live.charges.exchangeTxnPercent * k, sebiFeePercent: live.charges.sebiFeePercent * k, stampDutyBuyPercent: live.charges.stampDutyBuyPercent * k } });
for (const profile of ["SWING", "POSITIONAL", "INTRADAY"] as Profile[]) {
  const tfs = PROFILE_TIMEFRAMES[profile];
  const per = profile === "INTRADAY" ? [] : ALL.filter((id) => ALL_STRATEGIES.find((s) => s.id === id)?.profiles.includes(profile)).map((id) => ({ key: id, enabled: [id], keep: (x: ReplayScan) => x.classStatus === "READY" }));
  const sets = [{ key: "A", enabled: ALL }, { key: "B", enabled: NINE }, ...per];
  const t0 = Date.now();
  for (const c of contracts) {
    const id = ids.get(c.spotInstrumentKey!); if (!id) continue;
    const hv = c.segment === "STOCK";
    const bars = { entry: await load(id, tfs.entry, hv), confirmation: await load(id, tfs.confirmation, hv), primary: await load(id, tfs.primary, hv), daily: await load(id, "day", hv) };
    const bySet = scanSymbolSets({ underlying: c.underlying, segment: c.segment, profile, bars, lotSize: c.lotSize, tickSize: c.tickSize || 0.05, radar: live, configVersion: null, assumedSpreadPercent: bt.assumedSpreadPercent, eventAt, sets, marketDaily: nifty.bars, calendar, vixDaily: vix });
    const ctx = seriesContext(bars.entry); const cl = bars.entry.map((b) => b.close);
    for (const set of sets) for (const rec of toRecommendations(bySet[set.key] ?? []).recommendations) {
      const s = rec.scan; const side = s.signal as "BUY" | "SELL";
      const sim = (cfg: RadarConfig, scn: Scenario) => simulate(rec, ctx, c.lotSize, profile, scn, { radar: cfg, maxHoldingBars: bt.maxHoldingBars[profile], exitAtTarget: bt.exitAtTarget }).trade;
      const trade = sim(live, S0); if (!trade) continue;
      const strategy = (s.strategyId ?? s.candidateStrategyId)!;
      const r = regimeAt(s.t);
      out.push({
        profile, set: set.key, strategy, side, symbol: c.underlying, segment: c.segment, sector: c.segment === "INDEX" ? "INDEX" : sectorOf(c.underlying), t: s.t,
        regime: r.label, vix: r.vix, breadth: r.breadth, ev24: calendar.some((e) => e.t > s.t && e.t <= s.t + 24 * 3_600_000 && affects(e, c.underlying)),
        trade, cost125: sim(scaled(1.25), { ...S0, slippageBps: 2.5 }), cost150: sim(scaled(1.5), { ...S0, slippageBps: 3 }),
        timeExit: profile === "SWING" && side === "SELL" && (strategy === "FUT-05" || strategy === "FUT-11") ? sim(live, { ...S0, exit: { kind: "HOLD_BARS", value: 7 } }) : null,
        acc5: s.barIndex + 5 < cl.length ? ((side === "BUY" ? 1 : -1) * (cl[s.barIndex + 5] - s.price) > 0 ? 1 : 0) : null,
      });
    }
  }
  console.log(`${profile}: ${out.filter((x) => x.profile === profile).length} trade rows in ${Math.round((Date.now() - t0) / 1000)}s`);
}

// --- verdicts (for scenario C): the latest replay's validation per strategy/side/style ----------------------------------
const lastRun = await prisma.futuresReplayRun.findFirst({ where: { status: "DONE" }, orderBy: { finishedAt: "desc" }, select: { id: true } });
const verdicts = new Map((await prisma.futuresStrategyValidation.findMany({ where: { runId: lastRun?.id }, select: { profile: true, strategyId: true, side: true, status: true } })).map((v) => [`${v.profile}:${v.strategyId}:${v.side}`, v.status]));

// --- metrics ----------------------------------------------------------------------------------------------------------------
function stats(ts: SimulatedTrade[]) {
  const n = ts.length; if (!n) return { n: 0, win: null as number | null, net: 0, pf: null as number | null, dd: 0, avgR: null as number | null };
  const pos = sum(ts.filter((t) => t.netPnl > 0).map((t) => t.netPnl)), neg = -sum(ts.filter((t) => t.netPnl <= 0).map((t) => t.netPnl));
  let eq = 0, pk = 0, dd = 0; for (const t of [...ts].sort((a, b) => a.exitTime - b.exitTime)) { eq += t.netPnl; pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq); }
  return { n, win: (100 * ts.filter((t) => t.netPnl > 0).length) / n, net: sum(ts.map((t) => t.netPnl)), pf: neg ? pos / neg : null, dd, avgR: sum(ts.map((t) => t.rMultiple)) / n };
}
function portfolio(rows: T[], capital: number) {
  const sorted = [...rows].sort((a, b) => a.trade.entryTime - b.trade.entryTime);
  let eq = capital, pk = capital, dd = 0, taken = 0;
  const open: Array<{ exit: number; pnl: number; group: string; side: string }> = [];
  const day = new Map<string, number>(), week = new Map<string, number>();
  const dk = (t: number) => new Date(t + 19_800_000).toISOString().slice(0, 10);
  const wk = (t: number) => { const d = new Date(t + 19_800_000); return new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY).toISOString().slice(0, 10); };
  const settle = (u: number) => { open.sort((a, b) => a.exit - b.exit); while (open.length && open[0].exit <= u) { const o = open.shift()!; eq += o.pnl; if (o.pnl < 0) { day.set(dk(o.exit), (day.get(dk(o.exit)) ?? 0) - o.pnl); week.set(wk(o.exit), (week.get(wk(o.exit)) ?? 0) - o.pnl); } pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq); } };
  for (const x of sorted) {
    const t = x.trade; settle(t.entryTime);
    const lots = Math.floor((eq * 0.0025) / (Math.abs(t.entryPrice - t.stop) * t.lotSize + t.charges));
    if (lots < 1 || open.length >= 3 || (day.get(dk(t.entryTime)) ?? 0) >= eq * 0.01 || (week.get(wk(t.entryTime)) ?? 0) >= eq * 0.025) continue;
    const group = x.sector ?? x.symbol;
    if (open.some((o) => o.group === group && o.side === x.side)) continue;
    if (sum(open.map(() => 0.0025 * eq)) + 0.0025 * eq > 0.0075 * eq + 1e-6) continue; // aggregate planned risk <= 0.75%
    taken++; open.push({ exit: t.exitTime, pnl: (t.netPnl / t.lots) * lots, group, side: x.side });
  }
  settle(Number.MAX_SAFE_INTEGER);
  return { taken, ret: ((eq - capital) / capital) * 100, ddPct: (dd / capital) * 100, net: eq - capital };
}
const perStrat = (r: T) => !["A", "B"].includes(r.set);
const scen: Array<[string, string, (r: T) => boolean, (r: T) => SimulatedTrade | null]> = [
  ["A", "All enabled strategies (combined, live filters)", (r) => r.set === "A", (r) => r.trade],
  ["B", "Previous nine strategies (combined, live filters)", (r) => r.set === "B", (r) => r.trade],
  ["C-READY", "Exact live rules: READY trades (validated + permitted)", (r) => perStrat(r) && permissionFor(live, r.profile, r.strategy, r.side).recommendationEnabled && ["VALIDATED", "CONDITIONALLY_VALIDATED"].includes(verdicts.get(`${r.profile}:${r.strategy}:${r.side}`) ?? ""), (r) => r.trade],
  ["C-RESEARCH", "Exact live rules: automatic paper research (permitted, not FAILED)", (r) => perStrat(r) && permissionFor(live, r.profile, r.strategy, r.side).paperTradingEnabled && verdicts.get(`${r.profile}:${r.strategy}:${r.side}`) !== "FAILED", (r) => r.trade],
  ["D", "Research candidates only (FUT-01/05 SELL, FUT-09 BUY/SELL, FUT-11 BUY - Swing)", (r) => perStrat(r) && RESEARCH.has(`${r.profile}:${r.strategy}:${r.side}`), (r) => r.trade],
  ["G", "A + no high/medium economic event in the next 24h (all sides)", (r) => r.set === "A" && !r.ev24, (r) => r.trade],
  ["H", "Regime-based selection (hypothesis map; per-strategy trades)", (r) => perStrat(r) && regimeAllows(r), (r) => r.trade],
  ["J", "D with FUT-05/FUT-11 SELL 1-session time exit", (r) => perStrat(r) && (RESEARCH.has(`${r.profile}:${r.strategy}:${r.side}`) || (r.profile === "SWING" && r.side === "SELL" && r.strategy === "FUT-11")), (r) => r.timeExit ?? r.trade],
];
function regimeAllows(r: T): boolean {
  const fam = familyOf.get(r.strategy) ?? "";
  switch (r.regime) {
    case "BULL_TREND": return r.side === "BUY" && (fam === "TREND" || fam === "MOMENTUM");
    case "BEAR_TREND": return r.side === "SELL" && (fam === "TREND" || fam === "MOMENTUM" || r.strategy === "FUT-05");
    case "LOW_VOLATILITY": return r.profile === "SWING" && r.side === "SELL" && ["FUT-01", "FUT-05", "FUT-09"].includes(r.strategy);
    case "SIDEWAYS": return fam === "REVERSAL" || fam === "MEAN_REVERSION";
    case "HIGH_VOLATILITY": return r.strategy === "FUT-11";
    case "TREND_EXHAUSTION": return fam === "REVERSAL";
    default: return false; // REGIME_TRANSITION: stand aside
  }
}
const overall: Array<Array<string | number | null>> = [["scenario", "description", "style", "trades", "win_%", "net", "PF", "avgR", "drawdown", "net_cost125", "net_cost150", "portfolio_25L_trades", "portfolio_25L_return_%", "portfolio_25L_dd_%", "portfolio_1Cr_trades", "portfolio_1Cr_return_%", "portfolio_1Cr_dd_%"]];
for (const [id, desc, keep, pick] of scen) for (const profile of ["SWING", "POSITIONAL", "INTRADAY", "ALL"]) {
  const rows = out.filter((r) => keep(r) && (profile === "ALL" || r.profile === profile)).filter((r) => pick(r));
  if (!rows.length && profile !== "ALL") continue;
  const s = stats(rows.map((r) => pick(r)!));
  const p25 = portfolio(rows, 2_500_000), p1c = portfolio(rows, 10_000_000);
  overall.push([id, desc, profile, s.n, s.win, s.net, s.pf, s.avgR, s.dd, sum(rows.map((r) => r.cost125?.netPnl ?? 0)), sum(rows.map((r) => r.cost150?.netPnl ?? 0)), p25.taken, p25.ret, p25.ddPct, p1c.taken, p1c.ret, p1c.ddPct]);
}
write("overall_scenarios.csv", overall);

// --- strategy performance (per-strategy sets) ---------------------------------------------------------------------------------
const stratRows: Array<Array<string | number | null>> = [["strategy", "side", "style", "trades", "acc5_%", "PF", "net", "avgR", "validation_verdict", "permission", "decision"]];
const groups = new Map<string, T[]>();
for (const r of out.filter(perStrat)) { const k = `${r.profile}:${r.strategy}:${r.side}`; if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(r); }
for (const [k, rs] of [...groups].sort()) {
  const [profile, strategy, side] = k.split(":"); const s = stats(rs.map((r) => r.trade)); const p = permissionFor(live, profile, strategy, side);
  const acc = rs.filter((r) => r.acc5 !== null); const v = verdicts.get(k) ?? "-";
  const decision = !p.recommendationEnabled ? (p.radarVisible ? "PAUSE" : "REDESIGN") : p.paperTradingEnabled ? "RESEARCH (paper)" : v === "FAILED" ? "AVOID (failed)" : "MONITOR";
  stratRows.push([strategy, side, profile, s.n, acc.length ? (100 * sum(acc.map((r) => r.acc5!))) / acc.length : null, s.pf, s.net, s.avgR, v, `${p.recommendationEnabled ? "rec" : "-"}/${p.paperTradingEnabled ? "paper" : "-"}/${p.radarVisible ? "visible" : "hidden"}`, decision]);
}
write("strategy_performance.csv", stratRows);

// --- monthly (scenario A, Swing) and April-August investigation -------------------------------------------------------------------
const month = (t: number) => new Date(t + 19_800_000).toISOString().slice(0, 7);
const swingA = out.filter((r) => r.set === "A" && r.profile === "SWING");
const monthly: Array<Array<string | number | null>> = [["month", "dominant_regime", "trades", "win_%", "net", "PF", "best_strategy", "best_net", "worst_strategy", "worst_net", "stopped_never_0.25R_%", "gap_exits", "acc5_%"]];
for (const m of [...new Set(swingA.map((r) => month(r.t)))].sort()) {
  const rs = swingA.filter((r) => month(r.t) === m); const s = stats(rs.map((r) => r.trade));
  const reg = new Map<string, number>(); for (const r of rs) reg.set(r.regime, (reg.get(r.regime) ?? 0) + 1);
  const by = new Map<string, number>(); for (const r of rs) { const k = `${r.strategy} ${r.side}`; by.set(k, (by.get(k) ?? 0) + r.trade.netPnl); }
  const sortedBy = [...by].sort((a, b) => b[1] - a[1]);
  const acc = rs.filter((r) => r.acc5 !== null);
  monthly.push([m, [...reg].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${Math.round((100 * v) / rs.length)}%`).slice(0, 2).join(", "), s.n, s.win, s.net, s.pf, sortedBy[0]?.[0] ?? "", sortedBy[0]?.[1] ?? null, sortedBy.at(-1)?.[0] ?? "", sortedBy.at(-1)?.[1] ?? null,
    (100 * rs.filter((r) => (r.trade.exitReason === "STOP" || r.trade.exitReason === "AMBIGUOUS_STOP") && r.trade.mfeR < 0.25).length) / rs.length, rs.filter((r) => r.trade.gapThroughStop).length, acc.length ? (100 * sum(acc.map((r) => r.acc5!))) / acc.length : null]);
}
write("monthly_swing_A.csv", monthly);
const inAA = (r: T) => ["2026-04", "2026-05", "2026-06", "2026-07", "2026-08"].includes(month(r.t));
const inv: Array<Array<string | number | null>> = [["factor", "value", "apr_aug_trades", "apr_aug_net", "apr_aug_PF", "other_months_trades", "other_months_net", "other_months_PF"]];
const cut = (name: string, g: (r: T) => string) => {
  const vals = [...new Set(swingA.map(g))].sort();
  for (const v of vals) { const a = stats(swingA.filter((r) => inAA(r) && g(r) === v).map((r) => r.trade)), o = stats(swingA.filter((r) => !inAA(r) && g(r) === v).map((r) => r.trade)); inv.push([name, v, a.n, a.net, a.pf, o.n, o.net, o.pf]); }
};
cut("side", (r) => r.side);
cut("strategy", (r) => `${r.strategy} ${r.side}`);
cut("market regime", (r) => r.regime);
cut("India VIX", (r) => (r.vix === null ? "n/a" : r.vix >= 18 ? ">=18" : r.vix >= 13 ? "13-18" : "<13"));
cut("breadth", (r) => (r.breadth === null ? "n/a" : r.breadth <= 0.4 ? "<=40%" : r.breadth >= 0.6 ? ">=60%" : "40-60%"));
cut("event in next 24h", (r) => (r.ev24 ? "yes" : "no"));
cut("exit", (r) => (r.trade.gapThroughStop ? "gap through stop" : r.trade.exitReason));
cut("5-bar direction right", (r) => (r.acc5 === null ? "n/a" : r.acc5 ? "yes" : "no"));
// Correlated exposure: other open Swing-A trades in the same direction at entry.
const conc = (r: T) => swingA.filter((x) => x !== r && x.side === r.side && x.trade.entryTime <= r.trade.entryTime && x.trade.exitTime > r.trade.entryTime).length;
cut("same-direction trades already open", (r) => { const n = conc(r); return n === 0 ? "0" : n <= 3 ? "1-3" : n <= 8 ? "4-8" : "9+"; });
const aa = swingA.filter(inAA), oth = swingA.filter((r) => !inAA(r));
inv.push(["costs", "charges", aa.length, -sum(aa.map((r) => r.trade.charges)), null, oth.length, -sum(oth.map((r) => r.trade.charges)), null]);
write("apr_aug_investigation.csv", inv);
console.log(`written ${outDir}`);
await prisma.$disconnect();
