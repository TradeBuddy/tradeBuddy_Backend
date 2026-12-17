import { prisma } from "../../../config/database.js";
import type { StrategyType } from "../../../models/strategy.model.js";
import type { PredictionDto } from "../../../models/prediction.model.js";
import { featuresAt, loadCompletedDailyBars, regimeAt, type DailyBar } from "../../../services/backtest.service.js";
import { predict } from "../../../services/predictionEngine.service.js";
import { LAYOUT, settleSynthetic, wouldTake, type LegSpec } from "../../../services/backtestStrategies.js";
import { cadenceFor } from "../../../services/backtest.service.js";
import { datedRates, chargeRuleOn, type Exchange } from "../../../services/chargeSchedule.js";
import { realizedVolatility } from "../../../services/technicalContext.service.js";

/**
 * Options research backtest v2 on REAL traded option prices (research only: reads candles, writes nothing).
 *
 * Corrections over v1 (minuteHistoryBacktest.ts), each found in the v1 audit:
 *  - Lot size: each contract's own historical lot (Instrument.lotSize of the expired contract), not today's.
 *  - Look-ahead: v1 decided on day t's completed daily bar but entered at day t's 15:00-15:30 option price - up to 30
 *    minutes BEFORE the bar it used had closed. v2 decides after day t's close and enters on the NEXT session at the
 *    first 1-minute price at or after 09:45 IST (stress: 10:15); strikes are placed on the underlying's 09:45 price.
 *  - Stock options are physically settled: v2 never settles a stock option at intrinsic value; it exits at the
 *    expiry-day closing price (paying the spread). Index options settle at intrinsic, with STT on exercise for
 *    in-the-money long legs.
 *  - Charges: the rate schedule in force on each fill's date (chargeSchedule.ts), NSE or BSE.
 *  - Execution is ESTIMATED: candles carry no bid/ask. The price is the traded 1-minute close; the spread is the median
 *    measured from live quotes 7-14 Dec 2026 (stress: 75th percentile, and 2x median), paid half per side.
 */

const IST = 19_800_000;
export const INDICES = new Set(["NIFTY", "SENSEX", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "BANKEX"]);
const BSE = new Set(["SENSEX", "BANKEX"]);

/** Full bid-ask spread as a fraction of price: [premium below, median, p75], measured 7-14 Dec 2026 from live quotes. */
const SPREAD: Record<"INDEX" | "STOCK", Array<[number, number, number]>> = {
  INDEX: [[5, 0.0488, 0.0952], [20, 0.0123, 0.0324], [100, 0.0187, 0.0748], [300, 0.0081, 0.0381], [Infinity, 0.0134, 0.0372]],
  STOCK: [[5, 0.0432, 0.087], [20, 0.0183, 0.0284], [100, 0.0139, 0.0342], [300, 0.0379, 0.1161], [Infinity, 0.0798, 0.1213]],
};
export type SpreadCase = "MEDIAN" | "P75" | "DOUBLE";
export function spreadFraction(seg: "INDEX" | "STOCK", premium: number, c: SpreadCase): number {
  const row = SPREAD[seg].find(([below]) => premium < below)!;
  return c === "P75" ? row[2] : c === "DOUBLE" ? row[1] * 2 : row[1];
}

export interface Quote { expiry: string; strike: number; type: "CE" | "PE"; lot: number; close: number | null; late: boolean; am: number | null; amLate: number | null }
export interface UnderlyingData {
  symbol: string; segment: "INDEX" | "STOCK"; exchange: Exchange; bars: DailyBar[]; index: Map<string, number>;
  chain: Map<string, Quote[]>; spotAm: Map<string, number>; spotAmLate: Map<string, number>; fut: Map<string, number>;
  /** date -> features/prediction per horizon, computed once and shared by every configuration. */
  decisions: Map<string, Map<number, Decision>>;
}
export interface Decision { prediction: PredictionDto; regime: string; rv: number | null; sigmaPct: number }

const istDate = (d: Date) => new Date(d.getTime() + IST).toISOString().slice(0, 10);
const dkey = (d: Date) => d.toISOString().slice(0, 10);

export async function loadUnderlying(symbol: string): Promise<UnderlyingData | null> {
  const segment: "INDEX" | "STOCK" = INDICES.has(symbol) ? "INDEX" : "STOCK";
  let loaded;
  try { loaded = await loadCompletedDailyBars(symbol, new Date(Date.UTC(2019, 0, 1)), new Date()); } catch { return null; }
  const bars = loaded.bars;
  const rows = await prisma.$queryRaw<Array<{ expiry: Date; strike: unknown; optionType: string; lotSize: number; d: Date; close: unknown; late: boolean; am: unknown; am_late: unknown }>>`
    SELECT i.expiry, i.strike, i."optionType", i."lotSize", q.d, q.close, q.late, q.am, q.am_late
    FROM (
      SELECT c."instrumentId", (c.timestamp + interval '5 hours 30 minutes')::date AS d,
        (array_agg(c.close ORDER BY c.timestamp DESC) FILTER (WHERE (c.timestamp + interval '5 hours 30 minutes')::time >= '13:30'))[1] AS close,
        bool_or((c.timestamp + interval '5 hours 30 minutes')::time >= '15:00') AS late,
        (array_agg(c.close ORDER BY c.timestamp) FILTER (WHERE (c.timestamp + interval '5 hours 30 minutes')::time >= '09:45' AND (c.timestamp + interval '5 hours 30 minutes')::time < '10:30'))[1] AS am,
        (array_agg(c.close ORDER BY c.timestamp) FILTER (WHERE (c.timestamp + interval '5 hours 30 minutes')::time >= '10:15' AND (c.timestamp + interval '5 hours 30 minutes')::time < '11:00'))[1] AS am_late
      FROM "Candle" c JOIN "Instrument" i ON i.id = c."instrumentId"
      WHERE i."underlyingSymbol" = ${symbol} AND i."instrumentType" = 'OPTION' AND c.interval = '1minute'
        AND (((c.timestamp + interval '5 hours 30 minutes')::time >= '09:45' AND (c.timestamp + interval '5 hours 30 minutes')::time < '11:00')
          OR ((c.timestamp + interval '5 hours 30 minutes')::time >= '13:30' AND (c.timestamp + interval '5 hours 30 minutes')::time < '15:30'))
      GROUP BY 1, 2
    ) q JOIN "Instrument" i ON i.id = q."instrumentId"`;
  const chain = new Map<string, Quote[]>();
  const num = (x: unknown) => (x === null || x === undefined ? null : Number(x) > 0 ? Number(x) : null);
  for (const r of rows) {
    const date = dkey(r.d);
    const q: Quote = { expiry: istDate(r.expiry), strike: Number(r.strike), type: r.optionType as "CE" | "PE", lot: r.lotSize, close: num(r.close), late: r.late, am: num(r.am), amLate: num(r.am_late) };
    if (!chain.has(date)) chain.set(date, []);
    chain.get(date)!.push(q);
  }
  const spotRows = await prisma.$queryRaw<Array<{ d: Date; am: unknown; am_late: unknown }>>`
    SELECT (c.timestamp + interval '5 hours 30 minutes')::date AS d,
      (array_agg(c.close ORDER BY c.timestamp) FILTER (WHERE (c.timestamp + interval '5 hours 30 minutes')::time >= '09:45'))[1] AS am,
      (array_agg(c.close ORDER BY c.timestamp) FILTER (WHERE (c.timestamp + interval '5 hours 30 minutes')::time >= '10:15'))[1] AS am_late
    FROM "Candle" c
    WHERE c."instrumentId" = ${loaded.instrument.id} AND c.interval = '1minute' AND c.timestamp >= '2024-09-01'
      AND (c.timestamp + interval '5 hours 30 minutes')::time >= '09:45' AND (c.timestamp + interval '5 hours 30 minutes')::time < '11:00'
    GROUP BY 1`;
  const spotAm = new Map<string, number>(), spotAmLate = new Map<string, number>();
  for (const r of spotRows) { const k = dkey(r.d); if (num(r.am)) spotAm.set(k, num(r.am)!); if (num(r.am_late)) spotAmLate.set(k, num(r.am_late)!); }
  const fut = new Map<string, number>();
  if (segment === "STOCK") {
    const fr = await prisma.$queryRaw<Array<{ d: Date; close: unknown }>>`
      SELECT DISTINCT ON ((c.timestamp + interval '5 hours 30 minutes')::date) (c.timestamp + interval '5 hours 30 minutes')::date AS d, c.close
      FROM "Candle" c JOIN "Instrument" i ON i.id = c."instrumentId"
      WHERE i."underlyingSymbol" = ${symbol} AND i."instrumentType" = 'FUTURE' AND c.interval = '5minute'
      ORDER BY (c.timestamp + interval '5 hours 30 minutes')::date, i.expiry ASC, c.timestamp DESC`;
    for (const r of fr) fut.set(dkey(r.d), Number(r.close));
  }
  return { symbol, segment, exchange: BSE.has(symbol) ? "BSE" : "NSE", bars, index: new Map(bars.map((b, i) => [b.date, i])), chain, spotAm, spotAmLate, fut, decisions: new Map() };
}

/** Split/bonus factor between the adjusted spot series and the price level that traded (1 when none). */
export function priceFactor(futClose: number | undefined, spotClose: number): number {
  if (!futClose || !(spotClose > 0)) return 1;
  const r = futClose / spotClose;
  return Math.abs(r - 1) > 0.08 ? r : 1;
}

export function decisionAt(u: UnderlyingData, t: number, h: number): Decision | null {
  const date = u.bars[t].date;
  let byH = u.decisions.get(date);
  if (!byH) { byH = new Map(); u.decisions.set(date, byH); }
  if (byH.has(h)) return byH.get(h)!;
  const hist = u.bars.slice(0, t + 1);
  const prediction = predict(featuresAt(hist, h));
  const range = prediction.expectedRange;
  const d = range ? { prediction, regime: regimeAt(hist), rv: realizedVolatility(hist.map((b) => ({ high: b.high, low: b.low, close: b.close }))), sigmaPct: (range.upperBound - range.lowerBound) / 2 / u.bars[t].close } : null;
  byH.set(h, d as Decision);
  return d;
}

// --- configuration ---------------------------------------------------------------------------------------------------

export interface StrikeShift { long: number; width: number }
export interface V2Config {
  id: string; label: string;
  strategies: StrategyType[];
  horizons: number[];
  /** NEAREST = the first expiry on/after the exit (production); a range = only an expiry that many CALENDAR days after entry. */
  expiryRule: "NEAREST" | { minDte: number; maxDte: number };
  exitRule: "FIXED" | "EXPIRY" | "RISK_MANAGED";
  entry: "NEXT_0945" | "NEXT_1015";
  spread: SpreadCase;
  /** Directional strike layout override, in units of the expected move (long leg offset toward ITM < 0, spread width). */
  strikes?: Partial<Record<StrategyType, StrikeShift>>;
  /** Extra decision filter (improved direction rules); true = trade. */
  filter?: (d: Decision, u: UnderlyingData, t: number, h: number) => boolean;
  /** Replaces the engine's direction call (improved direction model); "NONE" = no trade. */
  directionOverride?: (u: UnderlyingData, t: number, h: number) => "UP" | "DOWN" | "NEUTRAL" | "NONE";
  segments?: Array<"INDEX" | "STOCK">;
}

export interface Leg { action: "BUY" | "SELL"; type: "CE" | "PE"; strike: number; entry: number; exit: number; settled: boolean }
export interface V2Trade {
  config: string; symbol: string; segment: "INDEX" | "STOCK"; strategy: StrategyType; horizon: number; decisionDate: string; entryDate: string; exitDate: string; expiry: string; dte: number;
  direction: string; probabilityUp: number; regime: string; entrySpot: number; exitSpot: number; legs: Leg[]; lot: number; exitReason: string;
  grossPerLot: number; chargesPerLot: number; spreadPerLot: number; netPerLot: number; maxLossPerLot: number | null; r: number | null; directionHit: boolean | null;
  modelPerLot: number | null;
  /** Entry context for diagnostics: 20-day return %, distance from the 20-day average in ATRs, 20-day realized vol,
   *  ATM straddle-implied vol (from the entry prices) and its ratio to realized vol. */
  ctx: { r20: number | null; extAtr: number | null; rv: number | null; atmIv: number | null; ivRv: number | null };
}

/** Layout per strategy with an optional strike override for the 2-leg directional structures. */
function layoutFor(strategy: StrategyType, shift?: StrikeShift): LegSpec[] {
  const base = LAYOUT[strategy] as LegSpec[];
  if (!shift) return base;
  switch (strategy) {
    case "BEAR_PUT_SPREAD": return [{ action: "BUY", optionType: "PE", at: -shift.long }, { action: "SELL", optionType: "PE", at: -shift.long - shift.width }];
    case "BULL_CALL_SPREAD": return [{ action: "BUY", optionType: "CE", at: shift.long }, { action: "SELL", optionType: "CE", at: shift.long + shift.width }];
    case "LONG_PUT": return [{ action: "BUY", optionType: "PE", at: -shift.long }];
    case "LONG_CALL": return [{ action: "BUY", optionType: "CE", at: shift.long }];
    default: return base;
  }
}

/** Per-unit round-trip... per-fill charges on `date` for a list of fills (price per unit), per unit. */
export function fillCharges(fills: Array<{ side: "BUY" | "SELL"; price: number }>, lot: number, exchange: Exchange, date: string): number {
  const r = datedRates("OPTION", exchange, date < "2024-10-01" ? "2024-10-01" : date);
  let brokerage = 0, stt = 0, stamp = 0, exch = 0, sebi = 0;
  for (const f of fills) {
    const turnover = f.price * lot;
    brokerage += r.brokeragePerOrder;
    if (f.side === "SELL") stt += (turnover * r.sttSellPercent) / 100;
    else stamp += (turnover * r.stampDutyBuyPercent) / 100;
    exch += (turnover * (r.exchangeTxnPercent ?? 0.03503)) / 100;
    sebi += (turnover * r.sebiFeePercent) / 100;
  }
  return brokerage + stt + stamp + exch + sebi + ((brokerage + exch + sebi) * r.gstPercent) / 100;
}
export function exerciseStt(intrinsic: number, lot: number, date: string): number {
  const v = chargeRuleOn("STT_EXERCISE", "OPTION", "NSE", date).value ?? 0.125;
  return (intrinsic * lot * v) / 100;
}

function payoffAt(legs: Leg[], s: number): number {
  return legs.reduce((sum, l) => { const iv = l.type === "CE" ? Math.max(0, s - l.strike) : Math.max(0, l.strike - s); return sum + (l.action === "BUY" ? iv - l.entry : l.entry - iv); }, 0);
}
export function maxLossPerUnit(legs: Leg[], spot: number): number | null {
  if (payoffAt(legs, spot * 6) < payoffAt(legs, spot * 3) - 1e-6) return null;
  const worst = Math.min(...[0, ...legs.map((l) => l.strike), spot * 3].map((p) => payoffAt(legs, p)));
  return worst < 0 ? -worst : null;
}
export function maxProfitPerUnit(legs: Leg[], spot: number): number | null {
  if (payoffAt(legs, spot * 6) > payoffAt(legs, spot * 3) + 1e-6) return null;
  const best = Math.max(...[0, ...legs.map((l) => l.strike), spot * 3].map((p) => payoffAt(legs, p)));
  return best > 0 ? best : null;
}

function entryContext(u: UnderlyingData, t: number, spot: number, quotes: Array<Quote & { px: number }>, calDays: number, rv: number | null): V2Trade["ctx"] {
  const b = u.bars;
  const r20 = t >= 20 ? ((b[t].close - b[t - 20].close) / b[t - 20].close) * 100 : null;
  let extAtr: number | null = null;
  if (t >= 20) {
    const sma = b.slice(t - 19, t + 1).reduce((a, x) => a + x.close, 0) / 20;
    let tr = 0;
    for (let k = t - 13; k <= t; k++) tr += Math.max(b[k].high - b[k].low, Math.abs(b[k].high - b[k - 1].close), Math.abs(b[k].low - b[k - 1].close));
    extAtr = (b[t].close - sma) / (tr / 14);
  }
  // ATM straddle-implied vol: straddle ~= 0.8 * S * iv * sqrt(T) (Brenner-Subrahmanyam).
  const strikes = [...new Set(quotes.map((q) => q.strike))];
  const atm = strikes.length ? strikes.reduce((x, s) => (Math.abs(s - spot) < Math.abs(x - spot) ? s : x), strikes[0]) : null;
  const ce = quotes.find((q) => q.strike === atm && q.type === "CE"), pe = quotes.find((q) => q.strike === atm && q.type === "PE");
  const atmIv = ce && pe ? (ce.px + pe.px) / (0.8 * spot * Math.sqrt(calDays / 365)) : null;
  return { r20, extAtr, rv, atmIv, ivRv: atmIv !== null && rv ? atmIv / rv : null };
}

export type Skip = "NO_DECISION" | "NO_ENTRY_SPOT" | "NO_EXPIRY" | "NO_STRIKE" | "NO_ENTRY_PRICE" | "BAD_STRUCTURE" | "NO_EXIT_PRICE" | "SPLIT_IN_TRADE" | "PAST_DATA";

/** Every trade one configuration takes on one underlying. Pure apart from the shared decision cache. */
export function runConfig(u: UnderlyingData, cfg: V2Config, skips: Record<string, number>): V2Trade[] {
  const out: V2Trade[] = [];
  const skip = (k: Skip) => { skips[k] = (skips[k] ?? 0) + 1; };
  if (cfg.segments && !cfg.segments.includes(u.segment)) return out;
  const dates = [...u.chain.keys()].sort();
  for (const entryDate of dates) {
    const e = u.index.get(entryDate);
    if (e === undefined || e < 61) continue;
    const t = e - 1; // decision on the previous completed session
    for (const h of cfg.exitRule === "EXPIRY" ? [0] : cfg.horizons) {
      const hd = h || 5;
      const d = decisionAt(u, t, hd);
      if (!d) { skip("NO_DECISION"); continue; }
      const override = cfg.directionOverride ? cfg.directionOverride(u, t, hd) : null;
      if (override === "NONE") continue;
      const direction = (override ?? d.prediction.direction) as PredictionDto["direction"];
      const strategies = cfg.strategies.filter((s) => wouldTake(s, { direction }, d.regime));
      if (!strategies.length) continue;
      if (cfg.filter && !cfg.filter(d, u, t, hd)) continue;
      const exitIdx = cfg.exitRule === "EXPIRY" ? null : e + h - 1; // h=1: exit at the entry day's close
      if (exitIdx !== null && exitIdx >= u.bars.length) { skip("PAST_DATA"); continue; }
      const spotRaw = (cfg.entry === "NEXT_0945" ? u.spotAm : u.spotAmLate).get(entryDate);
      if (!spotRaw) { strategies.forEach(() => skip("NO_ENTRY_SPOT")); continue; }
      const f0 = u.segment === "STOCK" ? priceFactor(u.fut.get(entryDate), u.bars[e].close) : 1;
      const spot = spotRaw * f0;
      const sigma = d.sigmaPct * spot;
      const quotes = u.chain.get(entryDate)!;
      const priceOf = (q: Quote) => (cfg.entry === "NEXT_0945" ? q.am : q.amLate);
      const minExit = exitIdx !== null ? u.bars[exitIdx].date : entryDate;
      let expiries = [...new Set(quotes.filter((q) => priceOf(q) !== null).map((q) => q.expiry))].filter((x) => x >= minExit && x >= entryDate).sort();
      const dte = (x: string) => Math.round((Date.parse(x) - Date.parse(entryDate)) / 86_400_000);
      const rule = cfg.expiryRule;
      if (rule !== "NEAREST") expiries = expiries.filter((x) => dte(x) >= rule.minDte && dte(x) <= rule.maxDte);
      if (!expiries.length) { strategies.forEach(() => skip("NO_EXPIRY")); continue; }
      const expiry = expiries[0];
      const endIdx = cfg.exitRule === "EXPIRY" ? u.index.get(expiry) ?? null : exitIdx!;
      if (endIdx === null || endIdx === undefined || endIdx < e) { strategies.forEach(() => skip("PAST_DATA")); continue; }
      const endDate = u.bars[endIdx].date;
      if (endDate > expiry) { strategies.forEach(() => skip("NO_EXPIRY")); continue; }
      const f1 = u.segment === "STOCK" ? priceFactor(u.fut.get(endDate), u.bars[endIdx].close) : 1;
      if (Math.abs(f0 / f1 - 1) > 0.02) { strategies.forEach(() => skip("SPLIT_IN_TRADE")); continue; }
      const live = quotes.filter((q) => q.expiry === expiry && priceOf(q) !== null);
      const ctx = entryContext(u, t, spot, live.map((q) => ({ ...q, px: priceOf(q)! })), Math.max(1, Math.round((Date.parse(expiry) - Date.parse(entryDate)) / 86_400_000)), d.rv);
      const strikesOf = (type: "CE" | "PE") => [...new Set(live.filter((q) => q.type === type).map((q) => q.strike))].sort((a, b) => a - b);
      for (const strategy of strategies) {
        const layout = layoutFor(strategy, cfg.strikes?.[strategy]);
        const legs: Leg[] = [];
        let lot = 0;
        let failed: Skip | null = null;
        for (const spec of layout) {
          const list = strikesOf(spec.optionType);
          if (!list.length) { failed = "NO_ENTRY_PRICE"; break; }
          const target = spot + spec.at * sigma;
          const strike = list.reduce((b, s) => (Math.abs(s - target) < Math.abs(b - target) ? s : b), list[0]);
          const step = list.slice(1).reduce((m, s, i) => Math.min(m, s - list[i]), Infinity);
          if (Math.abs(strike - target) > Math.max(Number.isFinite(step) ? step * 1.01 : 0, 0.25 * sigma)) { failed = "NO_STRIKE"; break; }
          const q = live.find((x) => x.type === spec.optionType && x.strike === strike)!;
          lot = q.lot;
          legs.push({ action: spec.action, type: spec.optionType, strike, entry: priceOf(q)!, exit: NaN, settled: false });
        }
        if (failed) { skip(failed); continue; }
        if (!layout.every((a, i) => layout.every((b, j) => a.optionType !== b.optionType || a.at === b.at || Math.sign(a.at - b.at) === Math.sign(legs[i].strike - legs[j].strike)))) { skip("BAD_STRUCTURE"); continue; }
        const mtmAt = (idx: number): number | null => {
          const date = u.bars[idx].date;
          const qs = u.chain.get(date) ?? [];
          let v = 0;
          for (const l of legs) {
            const q = qs.find((x) => x.expiry === expiry && x.type === l.type && x.strike === l.strike);
            if (!q || q.close === null) return null;
            v += l.action === "BUY" ? q.close - l.entry : l.entry - q.close;
          }
          return v;
        };
        // Exit: risk-managed checks each session close in between (stop at half the max loss, target at half the max profit).
        let finalIdx = endIdx;
        let reason = cfg.exitRule === "EXPIRY" ? "EXPIRY" : "TIME";
        if (cfg.exitRule === "RISK_MANAGED") {
          const ml = maxLossPerUnit(legs, spot), mp = maxProfitPerUnit(legs, spot);
          for (let k = e; k < endIdx; k++) {
            const m = mtmAt(k);
            if (m === null) continue;
            if (ml !== null && m <= -0.5 * ml) { finalIdx = k; reason = "STOP"; break; }
            if (mp !== null && m >= 0.5 * mp) { finalIdx = k; reason = "TARGET"; break; }
          }
        }
        const exitDate = u.bars[finalIdx].date;
        const fX = u.segment === "STOCK" ? priceFactor(u.fut.get(exitDate), u.bars[finalIdx].close) : 1;
        const exitSpot = u.bars[finalIdx].close * fX;
        const settleAtExpiry = exitDate === expiry && u.segment === "INDEX";
        const exitQuotes = u.chain.get(exitDate) ?? [];
        for (const l of legs) {
          if (settleAtExpiry) { l.exit = l.type === "CE" ? Math.max(0, exitSpot - l.strike) : Math.max(0, l.strike - exitSpot); l.settled = true; continue; }
          const q = exitQuotes.find((x) => x.expiry === expiry && x.type === l.type && x.strike === l.strike);
          if (!q || q.close === null) { failed = "NO_EXIT_PRICE"; break; }
          l.exit = q.close;
        }
        if (failed) { skip(failed); continue; }
        const gross = legs.reduce((s, l) => s + (l.action === "BUY" ? l.exit - l.entry : l.entry - l.exit), 0) * lot;
        const entryFills = legs.map((l) => ({ side: l.action, price: l.entry }));
        const exitFills = legs.filter((l) => !l.settled).map((l) => ({ side: (l.action === "BUY" ? "SELL" : "BUY") as "BUY" | "SELL", price: l.exit }));
        let charges = fillCharges(entryFills, lot, u.exchange, entryDate) + (exitFills.length ? fillCharges(exitFills, lot, u.exchange, exitDate) : 0);
        for (const l of legs) if (l.settled && l.action === "BUY" && l.exit > 0) charges += exerciseStt(l.exit, lot, exitDate);
        const spread = legs.reduce((s, l) => s + (l.entry * spreadFraction(u.segment, l.entry, cfg.spread)) / 2 + (l.settled ? 0 : (l.exit * spreadFraction(u.segment, l.exit, cfg.spread)) / 2), 0) * lot;
        const net = gross - charges - spread;
        const ml = maxLossPerUnit(legs, spot);
        const dir = direction;
        let model: number | null = null;
        if (d.rv && d.rv > 0) {
          const m = settleSynthetic({ strategy, spot, exit: exitSpot, iv: d.rv, decisionDate: u.bars[t].date, horizonDays: Math.max(1, finalIdx - e + 1), lotSize: lot, live: { cadence: cadenceFor(u.symbol), spreadPercent: null } });
          model = m ? (m.pnlPercent / 100) * spot * lot : null;
        }
        out.push({
          config: cfg.id, symbol: u.symbol, segment: u.segment, strategy, horizon: h, decisionDate: u.bars[t].date, entryDate, exitDate, expiry, dte: dte(expiry),
          direction: dir, probabilityUp: d.prediction.probabilityUp, regime: d.regime, entrySpot: spot, exitSpot, legs, lot, exitReason: reason,
          grossPerLot: gross, chargesPerLot: charges, spreadPerLot: spread, netPerLot: net, maxLossPerLot: ml === null ? null : ml * lot, r: ml ? net / (ml * lot) : null,
          directionHit: dir === "UP" ? exitSpot > spot : dir === "DOWN" ? exitSpot < spot : null, modelPerLot: model, ctx,
        });
      }
    }
  }
  return out;
}
