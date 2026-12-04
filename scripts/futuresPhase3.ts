/**
 * Futures Radar V2 - Phase 3 engine runs (research only: no orders, nothing live changes, Options untouched).
 *
 * Two outputs, both from the unmodified V1 engine and simulator:
 *
 *  1. audit_trades.csv - every V1 trade (all strategies, each on its own, all styles, live filters OFF - the same trade
 *     set as the loss attribution report) with an INDEPENDENT bar-level re-check: fill after the signal bar and inside
 *     the fill bar's range, MFE / MAE recomputed from raw candles (and without the pre-fill part of a zone-edge fill
 *     bar), no earlier stop / target touch than the recorded exit, stop / gap exit prices, target on the fill bar,
 *     duplicates. Raw (pre-slippage) prices and lot size are exported so costs can be recomputed independently.
 *
 *  2. research_trades.csv - controlled research on the focus cohorts (SWING FUT-11 BUY, FUT-09 BUY, FUT-09 SELL) with
 *     the PRODUCTION radar config (live market-trend and context filters ON). Every pre-declared variant (see VARIANTS -
 *     fixed before any result was seen) is simulated on the same signals. Combined V2 candidates can be added with
 *     PHASE3_COMBOS='[{"id":..,"cohort":"FUT-11:BUY","entry":..,"stop":{..},"exit":{..}}]'.
 *
 *   npx tsx scripts/futuresPhase3.ts [audit|research|both]       (default both)
 *   FORWARD_FROM=2026-12-02T00:00:00+05:30 ... -> only signals at/after that instant (forward tracking)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "../src/config/database.js";
import * as repo from "../src/modules/futures/repositories/futuresInstrument.repository.js";
import { aggregateTo4h, closedBars, toBars, type Timeframe } from "../src/modules/futures/calculations/candles.js";
import { radarConfigSchema } from "../src/modules/futures/configurations/radar.config.js";
import { backtestConfigSchema } from "../src/modules/futures/configurations/backtest.config.js";
import { PROFILE_TIMEFRAMES, type Profile } from "../src/modules/futures/strategies/types.js";
import type { Bar } from "../src/modules/futures/types/futures.types.js";
import { listContracts } from "../src/modules/futures/services/futuresContracts.service.js";
import { scanSymbolSets, type ReplayScan } from "../src/modules/futures/replay/scanner.js";
import { seriesContext, simulate, toRecommendations, type Scenario, type SimulatedTrade } from "../src/modules/futures/replay/simulate.js";
import { sectorOf } from "../src/services/sector.service.js";
import { ALL_STRATEGIES } from "../src/modules/futures/strategies/catalog.js";

const DAY = 86_400_000;
const HISTORY_DAYS = 1900;
const mode = (process.argv[2] ?? "both") as "audit" | "research" | "both";
const forwardFrom = process.env.FORWARD_FROM ? Date.parse(process.env.FORWARD_FROM) : null;
const now = Date.now();
const prodRadar = radarConfigSchema.parse({});
const rawRadar = { ...prodRadar, marketTrendFilter: { ...prodRadar.marketTrendFilter, enabled: false }, contextFilters: {} };
const bt = backtestConfigSchema.parse({});
const outDir = process.env.PHASE3_OUT ?? path.join("storage", "futures-phase3", new Date(now).toISOString().replace(/[:.]/g, "-"));
mkdirSync(outDir, { recursive: true });
const ALL_IDS = ALL_STRATEGIES.map((s) => s.id);
const familyOf = new Map(ALL_STRATEGIES.map((s) => [s.id, s.family]));
const versionOf = new Map(ALL_STRATEGIES.map((s) => [s.id, s.version]));

// --- pre-declared research variants (one factor changed at a time vs V1) - fixed 2026-12-01 before any result -----------
const S0: Scenario = { id: "V1", label: "V1 baseline: entry zone, original stop, full exit at T2", entry: "ENTRY_ZONE", stop: { kind: "ORIGINAL" }, exit: { kind: "ORIGINAL" }, slippageBps: 2, charges: true };
const v = (id: string, label: string, p: Partial<Scenario>): Scenario => ({ ...S0, id, label, ...p });
export const VARIANTS: Scenario[] = [
  S0,
  v("E1", "Entry: next bar open (no zone)", { entry: "NEXT_OPEN" }),
  v("E2", "Entry: 1 confirming close, then next open", { entry: "CONFIRM_1" }),
  v("E3", "Entry: 2 confirming closes, then next open", { entry: "CONFIRM_2" }),
  v("E4", "Entry: wait one bar, then open", { entry: "DELAY_1_BAR" }),
  v("S1", "Stop: 1.5 ATR from fill (target 2R)", { stop: { kind: "ATR", value: 1.5 } }),
  v("S2", "Stop: 2.0 ATR from fill (target 2R)", { stop: { kind: "ATR", value: 2.0 } }),
  v("S3", "Stop: 3.0 ATR from fill (target 2R)", { stop: { kind: "ATR", value: 3.0 } }),
  v("X1", "Exit: target 1R", { exit: { kind: "RR", value: 1 } }),
  v("X2", "Exit: target 1.5R", { exit: { kind: "RR", value: 1.5 } }),
  v("X3", "Exit: target 3R", { exit: { kind: "RR", value: 3 } }),
  v("X4", "Exit: T2, stop to net break-even after 1R", { exit: { kind: "BREAKEVEN_NET" } }),
  v("X5", "Exit: ATR trailing stop after 1R (no fixed target)", { exit: { kind: "TRAILING" } }),
  v("X6", "Exit: 5-bar structure trail after 1R (no fixed target)", { exit: { kind: "STRUCTURE_TRAIL", value: 5 } }),
  v("X7", "Exit: close back through EMA21 (no fixed target)", { exit: { kind: "EMA" } }),
  v("X8", "Exit: time - 7 hourly bars (about one session)", { exit: { kind: "HOLD_BARS", value: 7 } }),
  v("X9", "Exit: end of the entry session", { exit: { kind: "END_OF_DAY" } }),
];
const COHORTS = [{ strategy: "FUT-11", side: "BUY" }, { strategy: "FUT-09", side: "BUY" }, { strategy: "FUT-09", side: "SELL" }];
type Combo = { id: string; cohort: string; entry: Scenario["entry"]; stop: Scenario["stop"]; exit: Scenario["exit"] };
const combos: Combo[] = process.env.PHASE3_COMBOS ? JSON.parse(process.env.PHASE3_COMBOS) : [];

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
const windowMs = prodRadar.eventWindowHours * 3_600_000;
const eventAt = (t: number, u: string) => {
  const hit = events.find((e) => Math.abs(new Date(e.startDate).getTime() - t) <= windowMs && (e.marketsAffected.length === 0 || e.marketsAffected.includes("MARKET") || e.marketsAffected.includes(u)));
  return { available: true, blockingEvent: hit ? hit.name : null };
};
const niftyId = ids.get(contracts.find((c) => c.underlying === "NIFTY")?.spotInstrumentKey ?? "");
const marketDaily = niftyId ? await load(niftyId, "day", false) : undefined;
const calendar = (await prisma.marketEvent.findMany({ where: { riskLevel: { in: ["HIGH", "MEDIUM"] } }, select: { startDate: true, category: true, name: true, marketsAffected: true } }))
  .map((e) => ({ t: e.startDate.getTime(), category: String(e.category), name: e.name, markets: e.marketsAffected })).sort((a, b) => a.t - b.t);
const vixId = (await repo.findIdsByKeys(["NSE_INDEX|India VIX"]))[0]?.id;
const vixDaily = vixId ? await load(vixId, "day", false) : [];

const ist = (t: number) => new Date(t + 19_800_000).toISOString().slice(0, 16).replace("T", " ");
const f = (x: number | null | undefined, d = 4) => (x === null || x === undefined || !Number.isFinite(x) ? "" : Number(x.toFixed(d)));
const csv = (rows: Array<Array<string | number | null | undefined>>) => rows.map((r) => r.map((x) => (x === null || x === undefined ? "" : typeof x === "number" ? x : `"${String(x).replace(/"/g, '""')}"`)).join(",")).join("\n") + "\n";

// --- independent bar-level audit of one simulated trade ---------------------------------------------------------------
function auditTrade(t: SimulatedTrade, s: ReplayScan, bars: Bar[]) {
  const dir = t.side === "BUY" ? 1 : -1;
  const fi = t.fillIndex!, xi = t.exitIndex!;
  const fb = bars[fi];
  const raw = t.rawEntry ?? t.entryPrice;
  const rawExit = t.rawExit ?? t.exitPrice;
  const risk = Math.abs(t.entryPrice - t.stop);
  const eps = 0.011;
  let mfe = 0, mae = 0, mfeStrict = 0;
  for (let k = fi; k <= xi; k++) {
    const b = bars[k];
    if (k > fi && dir * (b.open - t.stop) <= 0 && t.gapThroughStop && k === xi) break; // gap exit bar: exit at its open
    const fav = (dir * ((dir === 1 ? b.high : b.low) - t.entryPrice)) / risk;
    const adv = (-dir * ((dir === 1 ? b.low : b.high) - t.entryPrice)) / risk;
    mfe = Math.max(mfe, fav); mae = Math.max(mae, adv);
    // Strict: a fill at the zone edge (not the open) can't claim the fill bar's earlier favourable extreme.
    const favStrict = k === fi && !t.filledAtOpen ? (dir * ((dir === 1 ? Math.max(b.close, raw) : Math.min(b.close, raw)) - t.entryPrice)) / risk : fav;
    mfeStrict = Math.max(mfeStrict, favStrict);
  }
  let earlierStop = false, earlierTarget = false;
  for (let k = fi + 1; k < xi; k++) {
    const b = bars[k];
    if (dir === 1 ? b.low <= t.stop - eps : b.high >= t.stop + eps) earlierStop = true;
    if (t.target !== null && (dir === 1 ? b.high >= t.target + eps : b.low <= t.target - eps)) earlierTarget = true;
  }
  const xb = bars[xi];
  const prev = xi > 0 ? bars[xi - 1] : null;
  const gapPct = prev ? ((xb.open - prev.close) / prev.close) * 100 : null;
  const stopPriceOk = t.exitReason === "STOP" ? (t.gapThroughStop ? Math.abs(rawExit - xb.open) <= eps && dir * (xb.open - t.stop) <= 0 : Math.abs(rawExit - t.stop) <= eps) : null;
  return {
    fillAfterSignal: fb.time >= s.t && fi > s.barIndex,
    fillInRange: raw >= fb.low - eps && raw <= fb.high + eps,
    mfeRecomputed: mfe, maeRecomputed: mae, mfeStrict,
    mfeMismatch: Math.abs(mfe - t.mfeR) > 0.01 || Math.abs(mae - t.maeR) > 0.01,
    earlierStop, earlierTarget, stopPriceOk, gapPct,
    targetOnFillBar: t.exitReason === "TARGET" && xi === fi && !t.filledAtOpen,
    stopOnFillBar: (t.exitReason === "STOP" || t.exitReason === "AMBIGUOUS_STOP") && xi === fi,
    signalToFillBars: fi - s.barIndex,
  };
}

const auditHeader = ["profile", "strategy", "strategy_version", "family", "side", "symbol", "segment", "sector", "signal_time", "fill_time", "exit_time", "entry_zone_lo", "entry_zone_hi",
  "fill_bar_open", "fill_bar_high", "fill_bar_low", "fill_bar_close", "filled_at_open", "raw_entry", "entry", "stop", "target", "raw_exit", "exit", "exit_reason", "gap_through_stop",
  "lot_size_used", "lots", "gross", "charges", "net", "R", "mfeR", "maeR", "holding_bars", "mfe_recomputed", "mae_recomputed", "mfe_strict", "mfe_mae_mismatch", "fill_after_signal",
  "fill_in_bar_range", "earlier_stop_touch", "earlier_target_touch", "stop_exit_price_ok", "exit_bar_gap_pct", "target_on_fill_bar", "stop_on_fill_bar", "signal_to_fill_bars", "atr", "duplicate"];
const researchHeader = ["cohort", "variant", "variant_label", "symbol", "segment", "sector", "signal_time", "fill_time", "exit_time", "side", "raw_entry", "entry", "stop", "target", "raw_exit", "exit",
  "exit_reason", "gap_through_stop", "lot_size_used", "lots", "gross", "charges", "net", "R", "mfeR", "maeR", "holding_bars", "filled_at_open", "not_executed_reason"];
const auditRows: Array<Array<string | number | null | undefined>> = [auditHeader];
const researchRows: Array<Array<string | number | null | undefined>> = [researchHeader];
const notExecuted = new Map<string, number>();

const profiles: Profile[] = mode === "research" ? ["SWING"] : ["SWING", "POSITIONAL", "INTRADAY"];
for (const profile of profiles) {
  const tfs = PROFILE_TIMEFRAMES[profile];
  const t0 = Date.now();
  let nAudit = 0, nResearch = 0;
  for (const c of contracts) {
    const id = ids.get(c.spotInstrumentKey!);
    if (!id) continue;
    const hasVolume = c.segment === "STOCK";
    const bars = { entry: await load(id, tfs.entry, hasVolume), confirmation: await load(id, tfs.confirmation, hasVolume), primary: await load(id, tfs.primary, hasVolume), daily: await load(id, "day", hasVolume) };
    const ctxS = seriesContext(bars.entry);
    const sector = sectorOf(c.underlying) ?? "";
    const cfgSim = (radar: typeof prodRadar) => ({ radar, maxHoldingBars: bt.maxHoldingBars[profile], exitAtTarget: bt.exitAtTarget });
    const base = { underlying: c.underlying, segment: c.segment, profile, bars, lotSize: c.lotSize, tickSize: c.tickSize || 0.05, configVersion: null, assumedSpreadPercent: bt.assumedSpreadPercent, eventAt };

    if (mode !== "research") {
      const sets = ALL_IDS.map((sid) => ({ key: sid, enabled: [sid], keep: (x: ReplayScan) => x.classStatus === "READY" }));
      const bySet = scanSymbolSets({ ...base, radar: rawRadar, sets });
      const keys = new Set<string>();
      for (const sid of ALL_IDS) {
        for (const rec of toRecommendations(bySet[sid] ?? []).recommendations) {
          if (forwardFrom !== null && rec.scan.t < forwardFrom) continue;
          const tr = simulate(rec, ctxS, c.lotSize, profile, S0, cfgSim(rawRadar)).trade;
          if (!tr || tr.fillIndex === undefined || tr.exitIndex === undefined) continue;
          const s = rec.scan;
          const a = auditTrade(tr, s, bars.entry);
          const dupKey = `${profile}|${sid}|${tr.side}|${c.underlying}|${tr.entryTime}`;
          const dup = keys.has(dupKey); keys.add(dupKey);
          const fam = familyOf.get(sid) ?? "";
          const fb = bars.entry[tr.fillIndex];
          auditRows.push([profile, sid, versionOf.get(sid), fam, tr.side, c.underlying, c.segment, sector, ist(s.t), ist(tr.entryTime), ist(tr.exitTime), s.entryMin, s.entryMax,
            fb.open, fb.high, fb.low, fb.close, tr.filledAtOpen ? "Y" : "N", f(tr.rawEntry), tr.entryPrice, tr.stop, tr.target, f(tr.rawExit), tr.exitPrice, tr.exitReason, tr.gapThroughStop ? "Y" : "N",
            tr.lotSize, tr.lots, tr.grossPnl, tr.charges, tr.netPnl, tr.rMultiple, tr.mfeR, tr.maeR, tr.holdingBars, f(a.mfeRecomputed, 3), f(a.maeRecomputed, 3), f(a.mfeStrict, 3),
            a.mfeMismatch ? "Y" : "N", a.fillAfterSignal ? "Y" : "N", a.fillInRange ? "Y" : "N", a.earlierStop ? "Y" : "N", a.earlierTarget ? "Y" : "N",
            a.stopPriceOk === null ? "" : a.stopPriceOk ? "Y" : "N", f(a.gapPct, 3), a.targetOnFillBar ? "Y" : "N", a.stopOnFillBar ? "Y" : "N", a.signalToFillBars, f(s.indicators.atr, 4), dup ? "DUPLICATE" : ""]);
          nAudit++;
        }
      }
    }

    if (mode !== "audit" && profile === "SWING") {
      const focus = [...new Set(COHORTS.map((k) => k.strategy))];
      const sets = focus.map((sid) => ({ key: sid, enabled: [sid], keep: (x: ReplayScan) => x.classStatus === "READY" }));
      const bySet = scanSymbolSets({ ...base, radar: prodRadar, sets, marketDaily, calendar, vixDaily } as Parameters<typeof scanSymbolSets>[0]);
      for (const k of COHORTS) {
        const recs = toRecommendations(bySet[k.strategy] ?? []).recommendations.filter((r) => r.scan.signal === k.side && (forwardFrom === null || r.scan.t >= forwardFrom));
        const variants: Scenario[] = [...VARIANTS, ...combos.filter((x) => x.cohort === `${k.strategy}:${k.side}`).map((x) => ({ ...S0, id: x.id, label: `Combined candidate: entry ${x.entry}, stop ${JSON.stringify(x.stop)}, exit ${JSON.stringify(x.exit)}`, entry: x.entry, stop: x.stop, exit: x.exit }))];
        for (const sc of variants) {
          for (const rec of recs) {
            const ex = simulate(rec, ctxS, c.lotSize, profile, sc, cfgSim(prodRadar));
            const s = rec.scan;
            if (!ex.trade) {
              const why = (ex.notExecuted ?? "not executed").replace(/[0-9.,–-]+/g, "#");
              notExecuted.set(`${k.strategy}:${k.side}|${sc.id}|${why}`, (notExecuted.get(`${k.strategy}:${k.side}|${sc.id}|${why}`) ?? 0) + 1);
              researchRows.push([`${k.strategy}:${k.side}`, sc.id, sc.label, c.underlying, c.segment, sector, ist(s.t), "", "", k.side, "", "", "", "", "", "", "", "", c.lotSize, "", "", "", "", "", "", "", "", "", ex.notExecuted ?? ""]);
              continue;
            }
            const tr = ex.trade;
            researchRows.push([`${k.strategy}:${k.side}`, sc.id, sc.label, c.underlying, c.segment, sector, ist(s.t), ist(tr.entryTime), ist(tr.exitTime), tr.side, f(tr.rawEntry), tr.entryPrice, tr.stop, tr.target,
              f(tr.rawExit), tr.exitPrice, tr.exitReason, tr.gapThroughStop ? "Y" : "N", tr.lotSize, tr.lots, tr.grossPnl, tr.charges, tr.netPnl, tr.rMultiple, tr.mfeR, tr.maeR, tr.holdingBars, tr.filledAtOpen ? "Y" : "N", ""]);
            nResearch++;
          }
        }
      }
    }
  }
  console.log(`${profile}: audit ${nAudit} trades, research ${nResearch} variant-trades in ${Math.round((Date.now() - t0) / 1000)}s`);
}

if (mode !== "research") writeFileSync(path.join(outDir, "audit_trades.csv"), csv(auditRows));
if (mode !== "audit") {
  writeFileSync(path.join(outDir, "research_trades.csv"), csv(researchRows));
  writeFileSync(path.join(outDir, "variants.json"), JSON.stringify({ declaredAt: "2026-12-01", baseline: S0, variants: VARIANTS, combos, cohorts: COHORTS, config: "production radar config (market-trend + context filters ON)", slippageBps: 2 }, null, 1));
}
writeFileSync(path.join(outDir, "run.json"), JSON.stringify({ generatedAt: new Date(now).toISOString(), mode, forwardFrom: forwardFrom === null ? null : new Date(forwardFrom).toISOString(), contracts: contracts.length, strategyVersions: Object.fromEntries(versionOf), notExecuted: Object.fromEntries(notExecuted) }, null, 1));
console.log(`written ${outDir}`);
await prisma.$disconnect();
