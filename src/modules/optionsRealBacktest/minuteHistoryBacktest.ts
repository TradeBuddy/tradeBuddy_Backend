import { prisma } from "../../config/database.js";
import { logger } from "../../utils/logger.js";
import type { StrategyLegDto, StrategyType } from "../../models/strategy.model.js";
import type { PredictionDto } from "../../models/prediction.model.js";
import { featuresAt, loadCompletedDailyBars, regimeAt, cadenceFor, type DailyBar } from "../../services/backtest.service.js";
import { predict } from "../../services/predictionEngine.service.js";
import { LAYOUT, settleSynthetic, wouldTake, type LegSpec } from "../../services/backtestStrategies.js";
import { STRATEGY_CATALOG } from "../../services/strategyCatalog.js";
import { restrictionFor } from "../../services/radarOutput.js";
import { estimateTransactionCost } from "../../services/payoff.service.js";
import { realizedVolatility } from "../../services/technicalContext.service.js";

/**
 * Options backtest on REAL traded option prices (research only - nothing is written, nothing is activated).
 *
 * Source: the 1-minute option candles downloaded from Upstox (expired + live contracts, Sep 2024 on). For each contract
 * and day the closing price is the last 1-minute close between 13:30 and 15:30 IST; a strike can be ENTERED only if it
 * traded in the last 30 minutes (15:00-15:30), so every entry is a price that really printed near the close.
 *
 * Decision: the live options prediction engine (predict + featuresAt, default parameters) on completed daily bars up to
 * the decision day; the live strategy filter (wouldTake: directional on a matching call, range on NEUTRAL, long vol in a
 * low-vol regime, overlays always). Legs: the radar's own layout (LAYOUT, in units of the prediction's expected move),
 * each snapped to the nearest strike that really traded - rejected when the nearest one is too far from the rule.
 * Expiry: the nearest one on or after the exit day. Exit `horizon` trading days later at that day's close, or at
 * intrinsic value on the underlying close when the contract expires that day.
 *
 * Costs: today's charges (estimateTransactionCost) + the bid-ask spread measured from the live quotes recorded 7-14 Dec
 * 2026 (median by premium size, index vs stock), paid half on entry and half on exit (not on expiry settlement).
 * Stress test: the 75th-percentile spread. Stock spot history is split-adjusted, option strikes are not: the stock's
 * own futures close sets the real price level on each day, so strikes are placed on the price that actually traded.
 */

const IST = 19_800_000;
export const HORIZONS = [1, 2, 3, 5] as const;
const INDICES = new Set(["NIFTY", "SENSEX", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "BANKEX"]);

/** Full bid-ask spread as a fraction of the option's price: [median, 75th percentile], measured 7-14 Dec 2026. */
const SPREAD: Record<"INDEX" | "STOCK", Array<[number, number, number]>> = {
  // [premium below, median, p75]
  INDEX: [[5, 0.0488, 0.0952], [20, 0.0123, 0.0324], [100, 0.0187, 0.0748], [300, 0.0081, 0.0381], [Infinity, 0.0134, 0.0372]],
  STOCK: [[5, 0.0432, 0.087], [20, 0.0183, 0.0284], [100, 0.0139, 0.0342], [300, 0.0379, 0.1161], [Infinity, 0.0798, 0.1213]],
};
function spreadFraction(seg: "INDEX" | "STOCK", premium: number, stress: boolean): number {
  const row = SPREAD[seg].find(([below]) => premium < below)!;
  return stress ? row[2] : row[1];
}

/** The strategies that can be tested here: not restricted (never recommended) and no next-month leg (not downloaded). */
export const TESTABLE: StrategyType[] = (Object.keys(STRATEGY_CATALOG) as StrategyType[]).filter((s) => !restrictionFor(s) && LAYOUT[s] && !LAYOUT[s]!.some((l) => l.back));
export const NOT_TESTABLE: Array<{ strategy: string; reason: string }> = (Object.keys(STRATEGY_CATALOG) as StrategyType[])
  .filter((s) => !TESTABLE.includes(s))
  .map((s) => ({ strategy: s, reason: restrictionFor(s) ? "restricted - never recommended by the app" : LAYOUT[s]?.some((l) => l.back) ? "needs a next-month leg (not in the downloaded window)" : "no leg layout" }));

interface Quote { expiry: string; strike: number; type: "CE" | "PE"; close: number; late: boolean }
type Chain = Map<string, Quote[]>; // date -> quotes

export interface OptionTrade {
  symbol: string; segment: "INDEX" | "STOCK"; strategy: StrategyType; horizon: number; date: string; exitDate: string; expiry: string;
  direction: PredictionDto["direction"]; regime: string; spot: number; exitSpot: number;
  legs: Array<{ action: "BUY" | "SELL"; type: "CE" | "PE"; strike: number; entry: number; exit: number; settled: boolean }>;
  lotSize: number; grossPerUnit: number; chargesPerUnit: number; spreadPerUnit: number; netPerUnit: number; netStressPerUnit: number;
  netPerLot: number; netStressPerLot: number; riskPerUnit: number | null; returnOnRisk: number | null; win: boolean;
  modelPerUnit: number | null;
}

export type Skip = "NO_CHAIN" | "NO_EXPIRY" | "NO_STRIKE" | "BAD_STRUCTURE" | "NO_EXIT_QUOTE" | "SPLIT_IN_TRADE";

const istDate = (d: Date) => new Date(d.getTime() + IST).toISOString().slice(0, 10);

/** Closing quotes of every option contract of `underlying`, by IST day. */
async function loadChain(underlying: string): Promise<Chain> {
  const rows = await prisma.$queryRaw<Array<{ expiry: Date; strike: unknown; optionType: string; d: Date; close: unknown; late: boolean }>>`
    SELECT i.expiry, i.strike, i."optionType", q.d, q.close, q.late
    FROM (
      SELECT DISTINCT ON (c."instrumentId", (c.timestamp + interval '5 hours 30 minutes')::date)
             c."instrumentId", (c.timestamp + interval '5 hours 30 minutes')::date AS d, c.close,
             (c.timestamp + interval '5 hours 30 minutes')::time >= '15:00' AS late
      FROM "Candle" c JOIN "Instrument" i ON i.id = c."instrumentId"
      WHERE i."underlyingSymbol" = ${underlying} AND i."instrumentType" = 'OPTION' AND c.interval = '1minute'
        AND (c.timestamp + interval '5 hours 30 minutes')::time >= '13:30' AND (c.timestamp + interval '5 hours 30 minutes')::time < '15:30'
      ORDER BY c."instrumentId", (c.timestamp + interval '5 hours 30 minutes')::date, c.timestamp DESC
    ) q JOIN "Instrument" i ON i.id = q."instrumentId"`;
  const chain: Chain = new Map();
  for (const r of rows) {
    const date = r.d.toISOString().slice(0, 10);
    const q: Quote = { expiry: istDate(r.expiry), strike: Number(r.strike), type: r.optionType as "CE" | "PE", close: Number(r.close), late: r.late };
    if (!(q.close > 0)) continue;
    if (!chain.has(date)) chain.set(date, []);
    chain.get(date)!.push(q);
  }
  return chain;
}

/** A stock's near-month futures close per day (unadjusted price level). */
async function futuresCloses(underlying: string): Promise<Map<string, number>> {
  const rows = await prisma.$queryRaw<Array<{ d: Date; close: unknown }>>`
    SELECT DISTINCT ON ((c.timestamp + interval '5 hours 30 minutes')::date) (c.timestamp + interval '5 hours 30 minutes')::date AS d, c.close
    FROM "Candle" c JOIN "Instrument" i ON i.id = c."instrumentId"
    WHERE i."underlyingSymbol" = ${underlying} AND i."instrumentType" = 'FUTURE' AND c.interval = '5minute'
    ORDER BY (c.timestamp + interval '5 hours 30 minutes')::date, i.expiry ASC, c.timestamp DESC`;
  return new Map(rows.map((r) => [r.d.toISOString().slice(0, 10), Number(r.close)]));
}

/** Split/bonus factor between the adjusted spot series and the price that traded that day (1 when none). */
function priceFactor(futClose: number | undefined, spotClose: number): number {
  if (!futClose || !(spotClose > 0)) return 1;
  const r = futClose / spotClose;
  return Math.abs(r - 1) > 0.08 ? r : 1;
}

/** Per-unit payoff at expiry of same-expiry legs at underlying price s, net of entry premiums. */
function payoffAt(legs: OptionTrade["legs"], s: number): number {
  return legs.reduce((sum, l) => {
    const intrinsic = l.type === "CE" ? Math.max(0, s - l.strike) : Math.max(0, l.strike - s);
    return sum + (l.action === "BUY" ? intrinsic - l.entry : l.entry - intrinsic);
  }, 0);
}
/** Max loss per unit at expiry, or null when unbounded (a short call not covered by a long one). */
function maxLoss(legs: OptionTrade["legs"], spot: number): number | null {
  const pts = [0, ...legs.map((l) => l.strike), spot * 3];
  const far1 = payoffAt(legs, spot * 3), far2 = payoffAt(legs, spot * 6);
  if (far2 < far1 - 1e-6) return null;
  const worst = Math.min(...pts.map((p) => payoffAt(legs, p)));
  return worst < 0 ? -worst : null;
}

export async function backtestUnderlying(symbol: string, opts: { horizons?: readonly number[] } = {}) {
  const segment: "INDEX" | "STOCK" = INDICES.has(symbol) ? "INDEX" : "STOCK";
  const trades: OptionTrade[] = [];
  const skips: Record<string, number> = {};
  const skip = (k: Skip) => { skips[k] = (skips[k] ?? 0) + 1; };
  let bars: DailyBar[];
  try {
    bars = (await loadCompletedDailyBars(symbol, new Date(Date.UTC(2019, 0, 1)), new Date())).bars;
  } catch (error) {
    logger.warn({ error, symbol }, "Options real backtest: no daily bars");
    return { symbol, segment, trades, skips: { NO_BARS: 1 }, decisions: 0, days: 0 };
  }
  const chain = await loadChain(symbol);
  const fut = segment === "STOCK" ? await futuresCloses(symbol) : new Map<string, number>();
  const lot = (await prisma.instrument.findFirst({ where: { underlyingSymbol: symbol, instrumentType: "OPTION" }, orderBy: [{ isActive: "desc" }, { expiry: "desc" }], select: { lotSize: true } }))?.lotSize ?? 1;
  const index = new Map(bars.map((b, i) => [b.date, i]));
  let decisions = 0;
  for (const [date, quotes] of [...chain.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const t = index.get(date);
    if (t === undefined || t < 60) continue;
    const hist = bars.slice(0, t + 1);
    const regime = regimeAt(hist);
    const rv = realizedVolatility(hist.map((b) => ({ high: b.high, low: b.low, close: b.close })));
    for (const h of opts.horizons ?? HORIZONS) {
      if (t + h >= bars.length) continue;
      const exitDate = bars[t + h].date;
      const prediction = predict(featuresAt(hist, h));
      const range = prediction.expectedRange;
      const strategies = TESTABLE.filter((s) => wouldTake(s, prediction, regime));
      if (!strategies.length || !range) continue;
      decisions++;
      const f0 = priceFactor(fut.get(date), bars[t].close);
      const f1 = priceFactor(fut.get(exitDate), bars[t + h].close);
      if (Math.abs(f0 / f1 - 1) > 0.02) { strategies.forEach(() => skip("SPLIT_IN_TRADE")); continue; }
      const spot = bars[t].close * f0;
      const exitSpot = bars[t + h].close * f1;
      const sigma = ((range.upperBound - range.lowerBound) / 2) * f0;
      const expiries = [...new Set(quotes.filter((q) => q.late).map((q) => q.expiry))].filter((e) => e >= exitDate).sort();
      if (!expiries.length) { strategies.forEach(() => skip("NO_EXPIRY")); continue; }
      const expiry = expiries[0];
      const live = quotes.filter((q) => q.late && q.expiry === expiry);
      const exitQuotes = chain.get(exitDate) ?? [];
      const strikesOf = (type: "CE" | "PE") => [...new Set(live.filter((q) => q.type === type).map((q) => q.strike))].sort((a, b) => a - b);
      const stepOf = (list: number[]) => list.slice(1).reduce((m, s, i) => Math.min(m, s - list[i]), Infinity);
      for (const strategy of strategies) {
        const layout = LAYOUT[strategy] as LegSpec[];
        const legs: OptionTrade["legs"] = [];
        let failed: Skip | null = null;
        for (const spec of layout) {
          const list = strikesOf(spec.optionType);
          if (!list.length) { failed = "NO_CHAIN"; break; }
          const target = spot + spec.at * sigma;
          const strike = list.reduce((best, s) => (Math.abs(s - target) < Math.abs(best - target) ? s : best), list[0]);
          const step = stepOf(list);
          if (Math.abs(strike - target) > Math.max(Number.isFinite(step) ? step * 1.01 : 0, 0.25 * sigma)) { failed = "NO_STRIKE"; break; }
          const entryQ = live.find((q) => q.type === spec.optionType && q.strike === strike)!;
          let exit: number; let settled = false;
          if (expiry <= exitDate) { exit = spec.optionType === "CE" ? Math.max(0, exitSpot - strike) : Math.max(0, strike - exitSpot); settled = true; }
          else {
            const q = exitQuotes.find((x) => x.expiry === expiry && x.type === spec.optionType && x.strike === strike);
            if (!q) { failed = "NO_EXIT_QUOTE"; break; }
            exit = q.close;
          }
          legs.push({ action: spec.action, type: spec.optionType, strike, entry: entryQ.close, exit, settled });
        }
        if (failed) { skip(failed); continue; }
        // The snapped strikes must keep the layout's order (distinct where the layout differs) - else it is not that strategy.
        const ordered = layout.every((a, i) => layout.every((b, j) => a.optionType !== b.optionType || a.at === b.at || Math.sign(a.at - b.at) === Math.sign(legs[i].strike - legs[j].strike)));
        if (!ordered) { skip("BAD_STRUCTURE"); continue; }
        const gross = legs.reduce((s, l) => s + (l.action === "BUY" ? l.exit - l.entry : l.entry - l.exit), 0);
        const dto = legs.map((l) => ({ action: l.action, optionType: l.type, strike: l.strike, ltp: l.entry, entryPrice: l.entry, expiry, instrumentKey: "", symbol: "", bid: null, ask: null, volume: null, oi: null, lotSize: lot })) as unknown as StrategyLegDto[];
        const charges = estimateTransactionCost(dto, lot) / lot;
        const spreadCost = (stress: boolean) => legs.reduce((s, l) => s + (l.entry * spreadFraction(segment, l.entry, stress)) / 2 + (l.settled ? 0 : (l.exit * spreadFraction(segment, l.exit, stress)) / 2), 0);
        const spread = spreadCost(false);
        const net = gross - charges - spread;
        const netStress = gross - charges - spreadCost(true);
        const risk = maxLoss(legs, spot);
        let model: number | null = null;
        if (rv && rv > 0) {
          const m = settleSynthetic({ strategy, spot, exit: exitSpot, iv: rv, decisionDate: date, horizonDays: h, lotSize: lot, live: { cadence: cadenceFor(symbol), spreadPercent: null } });
          model = m ? (m.pnlPercent / 100) * spot : null;
        }
        trades.push({
          symbol, segment, strategy, horizon: h, date, exitDate, expiry, direction: prediction.direction, regime, spot, exitSpot, legs, lotSize: lot,
          grossPerUnit: gross, chargesPerUnit: charges, spreadPerUnit: spread, netPerUnit: net, netStressPerUnit: netStress,
          netPerLot: net * lot, netStressPerLot: netStress * lot, riskPerUnit: risk, returnOnRisk: risk ? net / risk : null, win: net > 0, modelPerUnit: model,
        });
      }
    }
  }
  return { symbol, segment, trades, skips, decisions, days: chain.size };
}

// --- validation ------------------------------------------------------------------------------------------------------

export interface Stats { trades: number; net: number; gross: number; costs: number; winRate: number | null; profitFactor: number | null; avgRoR: number | null; netStress: number; maxDrawdown: number }
export function stats(ts: OptionTrade[]): Stats {
  const sorted = [...ts].sort((a, b) => a.exitDate.localeCompare(b.exitDate));
  let eq = 0, peak = 0, dd = 0;
  for (const t of sorted) { eq += t.netPerLot; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
  const won = ts.filter((t) => t.netPerLot > 0).reduce((s, t) => s + t.netPerLot, 0);
  const lost = -ts.filter((t) => t.netPerLot <= 0).reduce((s, t) => s + t.netPerLot, 0);
  const rr = ts.filter((t) => t.returnOnRisk !== null).map((t) => t.returnOnRisk!);
  return {
    trades: ts.length, net: Math.round(ts.reduce((s, t) => s + t.netPerLot, 0)), gross: Math.round(ts.reduce((s, t) => s + t.grossPerUnit * t.lotSize, 0)),
    costs: Math.round(ts.reduce((s, t) => s + (t.chargesPerUnit + t.spreadPerUnit) * t.lotSize, 0)),
    winRate: ts.length ? ts.filter((t) => t.win).length / ts.length : null, profitFactor: lost > 0 ? Math.round((won / lost) * 100) / 100 : null,
    avgRoR: rr.length ? Math.round((rr.reduce((s, x) => s + x, 0) / rr.length) * 1000) / 1000 : null,
    netStress: Math.round(ts.reduce((s, t) => s + t.netStressPerLot, 0)), maxDrawdown: Math.round(dd),
  };
}

export const RULES = { minTrades: 100, minProfitFactor: 1.3, minOosProfitFactor: 1.1, minProfitableHalves: 0.6, oosShare: 0.4 };

/** Walk-forward verdict: whole period + the last 40% (time order) as untouched out-of-sample + half-year stability + spread stress. */
export function verdict(ts: OptionTrade[], cutDate: string) {
  const all = stats(ts);
  const oos = stats(ts.filter((t) => t.date >= cutDate));
  const halves = new Map<string, OptionTrade[]>();
  for (const t of ts) { const k = `${t.date.slice(0, 4)}-H${Number(t.date.slice(5, 7)) <= 6 ? 1 : 2}`; halves.set(k, [...(halves.get(k) ?? []), t]); }
  const halfRows = [...halves.entries()].sort().map(([k, v]) => ({ half: k, ...stats(v) }));
  const profitableHalves = halfRows.length ? halfRows.filter((h) => h.net > 0).length / halfRows.length : 0;
  const reasons: string[] = [];
  if (all.trades < RULES.minTrades) reasons.push(`only ${all.trades} trades (need ${RULES.minTrades})`);
  if ((all.profitFactor ?? 0) < RULES.minProfitFactor) reasons.push(`profit factor ${all.profitFactor ?? "-"} < ${RULES.minProfitFactor}`);
  if (oos.net <= 0 || (oos.profitFactor ?? 0) < RULES.minOosProfitFactor) reasons.push(`out-of-sample net ${oos.net}, PF ${oos.profitFactor ?? "-"}`);
  if (profitableHalves < RULES.minProfitableHalves) reasons.push(`${Math.round(profitableHalves * 100)}% of half-years profitable`);
  if (all.netStress <= 0) reasons.push("loses at wider (75th-percentile) spreads");
  const status = all.trades < RULES.minTrades ? (all.net > 0 && (all.profitFactor ?? 0) >= RULES.minProfitFactor ? "PROMISING_FEW_TRADES" : "TOO_FEW_TRADES")
    : reasons.length === 0 ? "PASS" : (all.profitFactor ?? 0) >= 1.1 && oos.net > 0 ? "WATCH" : "FAIL";
  return { status, reasons, all, oos, profitableHalves, halves: halfRows };
}
