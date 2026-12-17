/**
 * Options research v2 - audit of v1, configurations A-J on real option prices, stress tests, gates (research only).
 *   npx tsx scripts/optionsResearchV2.ts [--symbols=NIFTY,SBIN]
 *   npx tsx scripts/optionsResearchV2.ts --source=bhavcopy   same engine on NSE end-of-day bhavcopy prices already on disk
 *     (entry = next session's opening trade, exits at session closes; writes storage/options-research-v2/bhavcopy-<IST time>/)
 * Reads storage/options-research-v2/direction-probabilities.json (optionsDirectionResearch.ts) for configuration F.
 * Writes storage/options-research-v2/<IST time>/report.json + CSVs.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import path from "node:path";
import { prisma } from "../src/config/database.js";
import type { StrategyType } from "../src/models/strategy.model.js";
import { loadBhavIndex, loadUnderlyingBhav } from "../src/modules/optionsRealBacktest/v2/bhavcopy.js";
import { loadUnderlying, runConfig, type UnderlyingData, type V2Config, type V2Trade } from "../src/modules/optionsRealBacktest/v2/engine.js";
import { bootstrap, gate, holm, metrics, portfolio, quarterOf, windows } from "../src/modules/optionsRealBacktest/v2/validation.js";
import { TESTABLE } from "../src/modules/optionsRealBacktest/minuteHistoryBacktest.js";

const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=")[1];
const ROOT = path.resolve("storage/options-research-v2");
const V1_DIR = path.resolve("storage/options-real-backtest/2026-12-14-15-21");
const BAD: StrategyType[] = ["IRON_CONDOR", "IRON_BUTTERFLY", "BUTTERFLY", "PUT_BUTTERFLY", "LONG_STRADDLE", "LONG_STRANGLE", "CALL_BACKSPREAD", "PUT_BACKSPREAD"];
const KEEP = TESTABLE.filter((s) => !BAD.includes(s));
const DIRECTIONAL: StrategyType[] = ["BEAR_PUT_SPREAD", "BULL_CALL_SPREAD", "LONG_PUT", "LONG_CALL"];
const H = [1, 2, 3, 5];
const BHAV = arg("source") === "bhavcopy";
// Minute data: the v1 report's out-of-sample start (both sides are now "seen" research data). Bhavcopy (Dec 2025 -
// Nov 2026): the middle of the period.
const SPLIT = BHAV ? "2026-06-01" : "2026-01-23";
const EMBARGO_DAYS = 7;
const DTE47 = { minDte: 4, maxDte: 7 };

// --- F: walk-forward direction model ------------------------------------------------------------------------------
let probs: Record<string, [number, number]> = {};
let thresholds: Record<string, { BULL: number; BEAR: number }> = {};
const probFile = path.join(ROOT, "direction-probabilities.json");
if (existsSync(probFile)) {
  probs = JSON.parse(readFileSync(probFile, "utf8"));
  thresholds = JSON.parse(readFileSync(path.join(ROOT, "direction.json"), "utf8")).thresholds;
}
const hBucket = (h: number) => (h <= 1 ? 1 : h <= 3 ? 3 : 5);
const modelDirection = (u: UnderlyingData, t: number, h: number) => {
  const p = probs[`${u.symbol}|${u.bars[t].date}|${hBucket(h)}`];
  const th = thresholds[`${u.segment}_h${hBucket(h)}`];
  if (!p || !th) return "NONE" as const;
  if (p[0] >= th.BULL && p[0] > p[1]) return "UP" as const;
  if (p[1] >= th.BEAR && p[1] > p[0]) return "DOWN" as const;
  return "NONE" as const;
};

const base = (o: Partial<V2Config> & { id: string; label: string }): V2Config => ({ strategies: TESTABLE, horizons: H, expiryRule: "NEAREST", exitRule: "FIXED", entry: "NEXT_0945", spread: "MEDIAN", ...o });
const STRIKE_VARIANTS = [-0.25, 0, 0.25].flatMap((long) => [0.5, 1].map((width) => ({ long, width })));

function configs(): V2Config[] {
  const list: V2Config[] = [
    base({ id: "B", label: "Real prices, production rules (corrected execution)" }),
    base({ id: "C", label: "B minus the 8 underperforming strategies", strategies: KEEP }),
    base({ id: "D", label: "C + expiry 4-7 calendar days away", strategies: KEEP, expiryRule: DTE47 }),
    base({ id: "E", label: "D + hold to expiry (index settles; stock exits expiry-day close)", strategies: KEEP, expiryRule: DTE47, exitRule: "EXPIRY" }),
    base({ id: "I", label: "D + risk-managed exit (stop 50% max loss / target 50% max profit at closes)", strategies: KEEP, expiryRule: DTE47, exitRule: "RISK_MANAGED" }),
    // Stress on B / D
    base({ id: "B_P75", label: "B at 75th-percentile spreads", spread: "P75" }),
    base({ id: "D_P75", label: "D at 75th-percentile spreads", strategies: KEEP, expiryRule: DTE47, spread: "P75" }),
    base({ id: "D_2X", label: "D at double spreads", strategies: KEEP, expiryRule: DTE47, spread: "DOUBLE" }),
    base({ id: "D_LATE", label: "D entered 30 minutes later (10:15)", strategies: KEEP, expiryRule: DTE47, entry: "NEXT_1015" }),
    // Expiry groups (section 7), on C's strategies
    ...[[0, 1], [2, 3], [4, 7], [8, 14], [15, 30], [31, 99]].map(([a, b]) => base({ id: `DTE_${a}_${b}`, label: `C with expiry ${a}-${b} calendar days away`, strategies: KEEP, expiryRule: { minDte: a, maxDte: b } })),
    // Strike variants (section 9) for the directional structures, on D
    ...STRIKE_VARIANTS.map((v) => base({ id: `G_${v.long}_${v.width}`, label: `D directional, long leg ${v.long > 0 ? "OTM" : v.long < 0 ? "ITM" : "ATM"} ${Math.abs(v.long)}σ, width ${v.width}σ`, strategies: DIRECTIONAL, expiryRule: DTE47, strikes: Object.fromEntries(DIRECTIONAL.map((s) => [s, v])) })),
  ];
  if (Object.keys(probs).length) {
    list.push(base({ id: "F", label: "D + walk-forward direction model (BULL/BEAR probability, NO TRADE when weak)", strategies: KEEP, expiryRule: DTE47, directionOverride: modelDirection }));
    list.push(base({ id: "F_E", label: "F + hold to expiry", strategies: KEEP, expiryRule: DTE47, exitRule: "EXPIRY", directionOverride: modelDirection }));
    list.push(base({ id: "F_I", label: "F + risk-managed exit", strategies: KEEP, expiryRule: DTE47, exitRule: "RISK_MANAGED", directionOverride: modelDirection }));
  }
  return list;
}

// --- walk-forward selections (G strikes, H cost gate, K expectancy gate) ----------------------------------------------
const before = (date: string, days: number) => new Date(Date.parse(date) - days * 86_400_000).toISOString().slice(0, 10);
const quarterStart = (q: string) => `${q.slice(0, 4)}-${String((Number(q.slice(6)) - 1) * 3 + 1).padStart(2, "0")}-01`;

/** G: per quarter, per strategy x segment, the strike variant with the best net on trades that EXITED before the quarter (embargoed). */
function selectStrikes(byVariant: Map<string, V2Trade[]>): V2Trade[] {
  const out: V2Trade[] = [];
  const quarters = [...new Set([...byVariant.values()].flat().map((t) => quarterOf(t.entryDate)))].sort();
  for (const q of quarters) {
    const cut = before(quarterStart(q), EMBARGO_DAYS);
    for (const strategy of DIRECTIONAL) for (const seg of ["INDEX", "STOCK"]) {
      let best: string | null = null, bestNet = -Infinity;
      for (const [id, ts] of byVariant) {
        const past = ts.filter((t) => t.strategy === strategy && t.segment === seg && t.exitDate < cut);
        if (past.length < 30) continue;
        const n = past.reduce((a, t) => a + t.netPerLot, 0) / past.length;
        if (n > bestNet) { bestNet = n; best = id; }
      }
      const chosen = best ?? "G_0_1"; // no history yet: the production layout (ATM long, 1σ width)
      out.push(...byVariant.get(chosen)!.filter((t) => t.strategy === strategy && t.segment === seg && quarterOf(t.entryDate) === q).map((t) => ({ ...t, config: "G" })));
    }
  }
  return out;
}
const entryCostRatio = (t: V2Trade) => (t.maxLossPerLot ? (t.chargesPerLot + t.spreadPerLot) / t.maxLossPerLot : Infinity);
/** H: per quarter, the cost-share threshold (cost / max loss) with the best past net; trades above it are rejected. */
function costGate(ts: V2Trade[]): V2Trade[] {
  const cands = [0.05, 0.1, 0.15, 0.2, 0.3, Infinity];
  const out: V2Trade[] = [];
  for (const q of [...new Set(ts.map((t) => quarterOf(t.entryDate)))].sort()) {
    const cut = before(quarterStart(q), EMBARGO_DAYS);
    const past = ts.filter((t) => t.exitDate < cut);
    let best = Infinity, bestNet = -Infinity;
    if (past.length >= 100) for (const c of cands) { const n = past.filter((t) => entryCostRatio(t) <= c).reduce((a, t) => a + t.netPerLot, 0); if (n > bestNet) { bestNet = n; best = c; } }
    out.push(...ts.filter((t) => quarterOf(t.entryDate) === q && entryCostRatio(t) <= best).map((t) => ({ ...t, config: "H" })));
  }
  return out;
}
/** K: net-expectancy gate - take a trade only if past similar trades (strategy, segment, DTE group) that exited before
 *  its entry (embargoed) have mean net - 1 standard error > 0 over >= 30 trades. */
function expectancyGate(ts: V2Trade[], id: string): V2Trade[] {
  const sorted = [...ts].sort((a, b) => a.entryDate.localeCompare(b.entryDate));
  const key = (t: V2Trade) => `${t.strategy}|${t.segment}|${t.dte <= 3 ? "0-3" : t.dte <= 7 ? "4-7" : "8+"}|${t.exitReason === "EXPIRY" ? "X" : t.horizon}`;
  const out: V2Trade[] = [];
  const groups = new Map<string, V2Trade[]>();
  for (const t of sorted) groups.set(key(t), [...(groups.get(key(t)) ?? []), t]);
  for (const list of groups.values()) {
    const byExit = [...list].sort((a, b) => a.exitDate.localeCompare(b.exitDate));
    const s1: number[] = [0], s2: number[] = [0];
    for (const p of byExit) { s1.push(s1[s1.length - 1] + p.netPerLot); s2.push(s2[s2.length - 1] + p.netPerLot ** 2); }
    for (const t of list) {
      const cut = before(t.entryDate, EMBARGO_DAYS);
      let lo = 0, hi = byExit.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (byExit[m].exitDate < cut) lo = m + 1; else hi = m; }
      const n = lo;
      if (n < 30) continue;
      const mean = s1[n] / n, variance = Math.max(0, (s2[n] - n * mean * mean) / (n - 1));
      if (mean - Math.sqrt(variance / n) > 0) out.push({ ...t, config: id });
    }
  }
  return out.sort((a, b) => a.entryDate.localeCompare(b.entryDate));
}

// --- audit of v1 ----------------------------------------------------------------------------------------------------
async function auditV1() {
  const csv = gunzipSync(readFileSync(path.join(V1_DIR, "trades.csv.gz"))).toString("utf8").split("\n");
  const head = csv[0].split(",");
  const rows = csv.slice(1).filter(Boolean).map((line) => { const cells: string[] = []; let cur = "", q = false; for (const ch of line) { if (ch === '"') q = !q; else if (ch === "," && !q) { cells.push(cur); cur = ""; } else cur += ch; } cells.push(cur); return Object.fromEntries(head.map((h, i) => [h, cells[i]])); });
  const num = (r: Record<string, string>, k: string) => Number(r[k]);
  const sum = (xs: Array<Record<string, string>>, f: (r: Record<string, string>) => number) => Math.round(xs.reduce((a, r) => a + f(r), 0));
  const pf = (xs: Array<Record<string, string>>) => { const w = xs.filter((r) => num(r, "Net/lot") > 0).reduce((a, r) => a + num(r, "Net/lot"), 0), l = -xs.filter((r) => num(r, "Net/lot") <= 0).reduce((a, r) => a + num(r, "Net/lot"), 0); return l ? Math.round((w / l) * 100) / 100 : null; };
  const uniq = new Map<string, Record<string, string>>(); for (const r of rows) uniq.set(`${r.Symbol}|${r.Date}|${r.Horizon}`, r);
  const acc = (d: string) => { const c = [...uniq.values()].filter((r) => r.Direction === d); return { calls: c.length, accuracy: Math.round((c.filter((r) => (d === "UP" ? num(r, "Exit spot") > num(r, "Spot") : num(r, "Exit spot") < num(r, "Spot"))).length / c.length) * 1000) / 10 }; };
  const dups = new Map<string, number>(); for (const r of rows) { const k = `${r.Symbol}|${r.Strategy}|${r.Horizon}|${r.Date}`; dups.set(k, (dups.get(k) ?? 0) + 1); }
  // Historical lot per (symbol, expiry) from the contracts themselves.
  const lots = await prisma.$queryRaw<Array<{ u: string; e: Date; lot: number }>>`SELECT "underlyingSymbol" u, expiry e, max("lotSize") lot FROM "Instrument" WHERE "instrumentType" = 'OPTION' GROUP BY 1, 2`;
  const lotOf = new Map(lots.map((l) => [`${l.u}|${new Date(l.e.getTime() + 19_800_000).toISOString().slice(0, 10)}`, l.lot]));
  let lotMismatch = 0, netHist = 0;
  for (const r of rows) { const h = lotOf.get(`${r.Symbol}|${r.Expiry}`); const v1 = num(r, "Lot"); if (h && h !== v1) lotMismatch++; netHist += h ? (num(r, "Net/lot") / v1) * h : num(r, "Net/lot"); }
  const stockSettled = rows.filter((r) => r.Segment === "STOCK" && r.Legs.includes("(expiry)")).length;
  const weird = rows.filter((r) => r.Legs.split(" | ").some((l) => { const m = l.match(/ ([\d.]+)->([\d.]+)/); return m ? Number(m[1]) <= 0.05 || Number(m[2]) / Math.max(0.05, Number(m[1])) > 50 : false; })).length;
  const badExpiry = rows.filter((r) => r.Expiry < r["Exit date"]).length;
  const dte = (r: Record<string, string>) => Math.round((Date.parse(r.Expiry) - Date.parse(r.Date)) / 86_400_000);
  const grp = (f: (r: Record<string, string>) => string | null) => { const m = new Map<string, Array<Record<string, string>>>(); for (const r of rows) { const k = f(r); if (k) m.set(k, [...(m.get(k) ?? []), r]); } return Object.fromEntries([...m].map(([k, v]) => [k, { trades: v.length, net: sum(v, (r) => num(r, "Net/lot")), pf: pf(v) }])); };
  return {
    reproduced: {
      trades: rows.length, net: sum(rows, (r) => num(r, "Net/lot")), gross: sum(rows, (r) => num(r, "Gross/unit") * num(r, "Lot")),
      costs: sum(rows, (r) => (num(r, "Charges/unit") + num(r, "Spread/unit")) * num(r, "Lot")), blackScholesTwin: sum(rows, (r) => Number(r["Model (Black-Scholes) net/lot"] || 0)),
      accuracy: { UP: acc("UP"), DOWN: acc("DOWN") }, marketUpShare: Math.round(([...uniq.values()].filter((r) => num(r, "Exit spot") > num(r, "Spot")).length / uniq.size) * 1000) / 10,
      fourLeg: grp((r) => (["IRON_CONDOR", "IRON_BUTTERFLY", "BUTTERFLY", "PUT_BUTTERFLY"].includes(r.Strategy) ? "4-leg" : null)),
      longVol: grp((r) => (["LONG_STRADDLE", "LONG_STRANGLE"].includes(r.Strategy) ? "straddle/strangle" : null)),
      dte: grp((r) => { const d = dte(r); return d <= 1 ? "0-1" : d <= 3 ? "2-3" : d <= 7 ? "4-7" : d <= 14 ? "8-14" : "15+"; }),
      settled: grp((r) => (r.Legs.includes("(expiry)") ? "held to expiry" : "closed before")), segment: grp((r) => r.Segment),
      bullish: grp((r) => (r.Direction === "UP" ? "UP" : r.Direction === "DOWN" ? "DOWN" : null)),
    },
    checks: {
      duplicateTrades: [...dups.values()].filter((n) => n > 1).length,
      overlappingPositions: "by design: a new trade every session per strategy and horizon while earlier ones are still open (5-day trades overlap ~5x) - the trade list is NOT a portfolio; v2 adds a capital-constrained portfolio simulation",
      lotSizeMismatch: { trades: lotMismatch, share: Math.round((lotMismatch / rows.length) * 1000) / 10, netWithHistoricalLots: Math.round(netHist) },
      lookAhead: "ALL v1 trades: decided on day t's completed daily bar but entered at day t's 15:00-15:30 option price (up to 30 min before that bar closed). v2 enters at 09:45 the next session.",
      stockOptionsSettledAtIntrinsic: stockSettled,
      suspiciousPrices: weird,
      expiryBeforeExit: badExpiry,
    },
  };
}

// --- section 5: bullish vs bearish diagnostics --------------------------------------------------------------------
function diagnostics(ts: V2Trade[]) {
  const dirTrades = ts.filter((t) => t.direction === "UP" || t.direction === "DOWN");
  const bucket = (name: string, f: (t: V2Trade) => string | null) => {
    const m = new Map<string, V2Trade[]>();
    for (const t of dirTrades) { const k = f(t); if (k !== null) m.set(`${t.direction}|${k}`, [...(m.get(`${t.direction}|${k}`) ?? []), t]); }
    return { name, rows: [...m].sort().map(([k, v]) => { const mm = metrics(v); return { key: k, trades: mm.trades, gross: mm.gross, net: mm.net, pf: mm.profitFactor, directionAccuracy: mm.directionAccuracy }; }) };
  };
  const q = (x: number | null, edges: number[], labels: string[]) => (x === null || !Number.isFinite(x) ? null : labels[edges.findIndex((e) => x < e)] ?? labels[labels.length - 1]);
  return [
    bucket("Trend maturity: 20-day return %", (t) => q(t.ctx.r20, [-5, -2, 0, 2, 5, Infinity], ["< -5", "-5..-2", "-2..0", "0..2", "2..5", "> 5"])),
    bucket("Extension: distance from 20-day average (ATRs)", (t) => q(t.ctx.extAtr, [-2, -1, 0, 1, 2, Infinity], ["< -2", "-2..-1", "-1..0", "0..1", "1..2", "> 2"])),
    bucket("Option price vs movement: ATM implied / realized vol", (t) => q(t.ctx.ivRv, [0.8, 1, 1.2, 1.5, Infinity], ["< 0.8", "0.8-1.0", "1.0-1.2", "1.2-1.5", "> 1.5"])),
    bucket("Regime", (t) => t.regime),
    bucket("Days to expiry", (t) => q(t.dte, [2, 4, 8, 15, Infinity], ["0-1", "2-3", "4-7", "8-14", "15+"])),
    bucket("Strategy", (t) => t.strategy),
    bucket("Segment", (t) => t.segment),
  ];
}

async function main() {
  const stamp = new Date(Date.now() + 19_800_000).toISOString().slice(0, 16).replace(/[T:]/g, "-");
  const out = path.join(ROOT, BHAV ? `bhavcopy-${stamp}` : stamp);
  mkdirSync(out, { recursive: true });
  const t0 = Date.now();
  const audit = BHAV ? null : await auditV1();
  if (audit) console.log("v1 audit:", JSON.stringify(audit.checks));
  // Bhavcopy: only underlyings with enough stored daily spot bars to make decisions (>= 62 sessions).
  const withBars = BHAV && !arg("symbols") ? (await prisma.$queryRaw<Array<{ s: string }>>`SELECT i.symbol s FROM "Candle" c JOIN "Instrument" i ON i.id = c."instrumentId" WHERE c.interval = 'day' AND i."instrumentType" IN ('EQUITY', 'INDEX') GROUP BY 1 HAVING count(*) >= 62`).map((r) => r.s) : null;
  const bhav = BHAV ? loadBhavIndex(new Set(arg("symbols")?.split(",") ?? withBars!)) : null;
  if (bhav) console.log(`bhavcopy: ${bhav.days.length} days (${bhav.days[0]} .. ${bhav.days[bhav.days.length - 1]}), ${bhav.rows} option rows, ${bhav.untradedDropped} untraded dropped, ${bhav.chain.size} underlyings`);
  const symbols = arg("symbols")?.split(",") ?? (bhav ? [...bhav.chain.keys()].sort() : (await prisma.instrument.findMany({ where: { instrumentType: "OPTION" }, distinct: ["underlyingSymbol"], select: { underlyingSymbol: true } })).map((r) => r.underlyingSymbol!).sort());
  const cfgs = configs().filter((c) => !(BHAV && c.entry === "NEXT_1015")); // no 10:15 price in end-of-day data
  const trades = new Map<string, V2Trade[]>(cfgs.map((c) => [c.id, []]));
  const skips = new Map<string, Record<string, number>>(cfgs.map((c) => [c.id, {}]));
  for (const [k, s] of symbols.entries()) {
    const t1 = Date.now();
    const u = bhav ? await loadUnderlyingBhav(s, bhav) : await loadUnderlying(s);
    if (!u) { if (!bhav) console.log(`${s}: no daily bars`); continue; }
    for (const c of cfgs) trades.get(c.id)!.push(...runConfig(u, c, skips.get(c.id)!));
    u.decisions.clear();
    console.log(`[${k + 1}/${symbols.length}] ${s} (${Math.round((Date.now() - t1) / 1000)}s) B=${trades.get("B")!.length} D=${trades.get("D")!.length}`);
  }
  // Derived configurations
  const variants = new Map([...trades].filter(([id]) => id.startsWith("G_")));
  const D = trades.get("D")!;
  const G = selectStrikes(variants);
  trades.set("G", G);
  trades.set("H", costGate(D));
  const A = trades.get("B")!.filter((t) => t.modelPerLot !== null).map((t) => ({ ...t, config: "A", netPerLot: t.modelPerLot as number, grossPerLot: t.modelPerLot as number, chargesPerLot: 0, spreadPerLot: 0 }));
  trades.set("A", A);
  // J: components that improved on D in BOTH halves (before / after SPLIT) - decided by rule, not by hand.
  const halfNet = (ts: V2Trade[], first: boolean) => ts.filter((t) => (first ? t.entryDate < SPLIT : t.entryDate >= SPLIT)).reduce((a, t) => a + t.netPerLot, 0);
  const improves = (id: string) => trades.has(id) && halfNet(trades.get(id)!, true) > halfNet(D, true) && halfNet(trades.get(id)!, false) > halfNet(D, false);
  const comp = { F: improves("F"), E: improves("E"), I: improves("I"), H: improves("H"), G: improves("G") };
  let jBase = comp.F ? (comp.E && (!comp.I || halfNet(trades.get("F_E")!, true) >= halfNet(trades.get("F_I")!, true)) ? "F_E" : comp.I ? "F_I" : "F") : comp.E ? "E" : comp.I ? "I" : "D";
  if (!trades.has(jBase)) jBase = "D";
  let J = trades.get(jBase)!.map((t) => ({ ...t, config: "J" }));
  if (comp.H) J = costGate(J).map((t) => ({ ...t, config: "J" }));
  trades.set("J", J);
  trades.set("K", expectancyGate(J, "K"));
  const labels: Record<string, string> = Object.fromEntries(cfgs.map((c) => [c.id, c.label]));
  Object.assign(labels, { A: "Existing production evidence: Black-Scholes prices for the same trades as B", G: "D directional strategies with strike layout chosen walk-forward (purged)", H: "D + cost gate (max cost / max-loss share chosen walk-forward)", J: `All supported corrections: ${jBase}${comp.H ? " + cost gate" : ""} (components improving D in both halves: ${Object.entries(comp).filter(([, v]) => v).map(([k]) => k).join(", ") || "none"})`, K: "J + net-expectancy gate (past similar trades, mean - 1 s.e. > 0)" });

  // Report per configuration
  const coverageOf = (id: string) => { const s = skips.get(id) ?? {}; const data = (s.NO_ENTRY_PRICE ?? 0) + (s.NO_EXIT_PRICE ?? 0) + (s.NO_ENTRY_SPOT ?? 0); const n = trades.get(id)!.length; return n + data ? n / (n + data) : 1; };
  const summary = [...trades].filter(([id]) => !id.startsWith("G_")).map(([id, ts]) => {
    const m = metrics(ts);
    return { id, label: labels[id] ?? id, ...m, firstHalf: metrics(ts.filter((t) => t.entryDate < SPLIT)), secondHalf: metrics(ts.filter((t) => t.entryDate >= SPLIT)), coverage: Math.round(coverageOf(id) * 1000) / 10, skips: skips.get(id) ?? {}, portfolio: portfolio(ts), windows: windows(ts) };
  });
  // Strategy-level gates on D and J (Holm over every combination tested in both).
  const stressOf = (id: string) => (id === "J" || id === "K" ? null : id === "D" ? "D_P75" : id === "B" ? "B_P75" : null);
  const combos: Array<{ config: string; strategy: string; segment: string; horizon: string; ts: V2Trade[] }> = [];
  for (const id of ["B", "D", "E", "F", "J", "K"]) {
    if (!trades.has(id)) continue;
    const ts = trades.get(id)!;
    const keys = new Set(ts.map((t) => `${t.strategy}|${t.segment}|${t.exitReason === "EXPIRY" ? "EXPIRY" : t.horizon}`));
    for (const k of keys) { const [strategy, segment, horizon] = k.split("|"); combos.push({ config: id, strategy, segment, horizon, ts: ts.filter((t) => t.strategy === strategy && t.segment === segment && String(t.exitReason === "EXPIRY" ? "EXPIRY" : t.horizon) === horizon) }); }
  }
  const boots = combos.map((c) => bootstrap(c.ts));
  const adj = holm(boots.map((b) => b.pValue));
  // Conservative-cost net per combo: same trades re-costed at the 75th-percentile spread (spread scales ~ p75/median).
  const gates = combos.map((c, i) => {
    const stressNet = c.ts.reduce((a, t) => a + t.grossPerLot - t.chargesPerLot - t.spreadPerLot * 2.5, 0);
    const g = gate(c.ts, { stressNet, coverage: coverageOf(c.config), adjustedP: adj[i], forwardTrades: 0, researchedOnSameData: true });
    const m = metrics(c.ts);
    return { config: c.config, strategy: c.strategy, segment: c.segment, horizon: c.horizon, trades: m.trades, net: m.net, pf: m.profitFactor, avgR: m.avgR, ci90: [boots[i].low, boots[i].high], pValue: boots[i].pValue, holmP: adj[i], classification: g.classification, why: g.why, checks: g.checks };
  });
  void stressOf;
  const diag = diagnostics(trades.get("B")!);
  const report = { generatedAt: new Date().toISOString(), source: BHAV ? "NSE F&O bhavcopy (end-of-day; entry = next session opening trade; estimated execution)" : "Upstox 1-minute candles (estimated execution)", split: SPLIT, embargoDays: EMBARGO_DAYS, combosTested: combos.length, audit, configurations: summary, components: comp, jBase, gates, diagnostics: diag };
  writeFileSync(path.join(out, "report.json"), JSON.stringify(report, null, 1));
  const csv = (rows: Array<Array<unknown>>) => rows.map((r) => r.map((c) => (typeof c === "string" && /[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c ?? "")).join(",")).join("\n");
  writeFileSync(path.join(out, "configurations.csv"), csv([["Config", "Label", "Trades", "Win rate", "Direction accuracy", "Gross", "Costs", "Net", "PF", "Avg win", "Avg loss", "Expectancy", "Avg R", "Max DD", "Max consecutive losses", "Net 1st half", "PF 1st half", "Net 2nd half", "PF 2nd half", "Portfolio return %", "Portfolio max DD %", "Coverage %"],
    ...summary.map((s) => [s.id, s.label, s.trades, s.winRate?.toFixed(3), s.directionAccuracy?.toFixed(3), s.gross, s.costs, s.net, s.profitFactor, s.avgWin, s.avgLoss, s.expectancy, s.avgR, s.maxDrawdown, s.maxConsecutiveLosses, s.firstHalf.net, s.firstHalf.profitFactor, s.secondHalf.net, s.secondHalf.profitFactor, s.portfolio.returnPct, s.portfolio.maxDrawdownPct, s.coverage])]));
  writeFileSync(path.join(out, "gates.csv"), csv([["Config", "Strategy", "Segment", "Horizon", "Trades", "Net", "PF", "Avg R", "CI90 low", "CI90 high", "p", "Holm p", "Classification", "Why"], ...gates.map((g) => [g.config, g.strategy, g.segment, g.horizon, g.trades, g.net, g.pf, g.avgR, g.ci90[0], g.ci90[1], g.pValue, g.holmP, g.classification, g.why])]));
  for (const id of ["B", "D", "J", "K"]) writeFileSync(path.join(out, `trades-${id}.json.gz`), gzipSync(JSON.stringify(trades.get(id))));
  console.log(`\nDone in ${Math.round((Date.now() - t0) / 60000)} min -> ${out}`);
  for (const s of summary) console.log(`${s.id.padEnd(8)} n=${String(s.trades).padStart(6)} net=${String(s.net).padStart(11)} PF=${s.profitFactor} dirAcc=${s.directionAccuracy?.toFixed(3)} H1=${s.firstHalf.net}/${s.firstHalf.profitFactor} H2=${s.secondHalf.net}/${s.secondHalf.profitFactor} port=${s.portfolio.returnPct}% dd=${s.portfolio.maxDrawdownPct}% | ${s.label}`);
  console.log("components improving D in both halves:", comp, "J base:", jBase);
  for (const g of gates.filter((x) => x.classification === "PRELIMINARY" || x.classification === "RESEARCH_ONLY").slice(0, 30)) console.log(`${g.classification.padEnd(14)} ${g.config} ${g.strategy} ${g.segment} ${g.horizon} n=${g.trades} PF=${g.pf} net=${g.net} holmP=${g.holmP}`);
}
main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
