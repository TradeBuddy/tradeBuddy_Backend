/**
 * Momentum V2 backtest (research only - reads storage/momentum-v2/*.json, writes storage/momentum-v2/results.json;
 * no DB writes, no orders, no production configuration touched).
 *
 * Usage: npx tsx --env-file=.env scripts/momentumV2Backtest.ts
 * Pre-registration: research/options/momentum-v2-preregistration-2026-12-09.json
 *
 *  1. Reconciles the production account's recorded auto-pilot trades (fills, charges, P&L, counts) - the Nov / Dec
 *     results as they happened, unchanged.
 *  2. Replays V1 with the production functions (middayMomentumSignal / middayMomentumExit) and checks that the V2
 *     engine with every rule off reproduces it.
 *  3. Replays every V2 variant (each rule alone, the mandatory set, each optional rule on top, all, adopted) on
 *     model option prices over Oct 2024 - Dec 2026, by period (train / validation / out-of-sample), walk-forward.
 *  4. Replays V1 and V2 on REAL option quotes for the days the app captured them.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
// autoSignals first: it and autoPilot import each other, and autoSignals reads autoPilot's constants at load.
import { roundTripCharges } from "../src/services/autoSignals.service.js";
import { middayMomentumExit, middayMomentumSignal, MOMENTUM_CHECKPOINTS } from "../src/services/autoPilot.service.js";
import { blackScholes } from "../src/utils/blackScholes.js";
import { ALL_RULES_ON, MANDATORY_RULES, NO_RULES, configHash, modeBlockers, momentumV2Config, type MomentumV2Config, type MomentumV2Rules } from "../src/services/momentumV2/config.js";
import { assessEntry, detectRegime, type Bar, type EntryAssessment, type Regime, type Side } from "../src/services/momentumV2/engine.js";
import { selectContract, tradeExpiry, type OptionQuote } from "../src/services/momentumV2/contract.js";
import { evaluateExit, openPosition, type V2Position } from "../src/services/momentumV2/exits.js";
import { emptyBook, entryRiskBlock, expireSuspension, lotsFor, recordEntry, recordExecutedClose, recordResearchClose, type RiskBook } from "../src/services/momentumV2/risk.js";

const DIR = path.join("storage", "momentum-v2");
const IST = 19_800_000, MIN = 60_000;
const SYMS = ["NIFTY", "SENSEX"] as const;
type Sym = (typeof SYMS)[number];
const STEP: Record<Sym, number> = { NIFTY: 50, SENSEX: 100 };
const IV_RATIO: Record<Sym, number> = { NIFTY: 1.06, SENSEX: 1.16 };
// MV2_SLIP: per-side slippage override for the cost scenarios (research assumption, default 0.3%).
const SPREAD = 0.0025, SLIP = Number(process.env.MV2_SLIP ?? 0.003), RATE = 0.065;
const PERIODS = { train: ["2024-10-01", "2025-09-30"], validation: ["2025-10-01", "2026-03-31"], oos: ["2026-04-01", "2026-12-08"] } as const;
type Period = keyof typeof PERIODS;
const periodOf = (d: string): Period => (d <= PERIODS.train[1] ? "train" : d <= PERIODS.validation[1] ? "validation" : "oos");
const istDate = (t: number) => new Date(t + IST).toISOString().slice(0, 10);
const istMin = (t: number) => { const d = new Date(t + IST); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const r2 = (v: number) => Math.round(v * 100) / 100;

// ---- data ------------------------------------------------------------------------------------------------------------
type Raw = [number, number, number, number, number];
const IX = JSON.parse(readFileSync(path.join(DIR, "index.json"), "utf8")) as Record<string, { m5?: Raw[]; day: Raw[] }>;
const toBar = (b: Raw): Bar => ({ t: b[0], o: b[1], h: b[2], l: b[3], c: b[4] });
const sessions = new Map<Sym, Map<string, Bar[]>>();
const daily = new Map<Sym, Bar[]>();
for (const s of SYMS) {
  const m = new Map<string, Bar[]>();
  for (const raw of IX[s].m5 ?? []) {
    const mins = istMin(raw[0]);
    if (mins < 555 || mins > 925) continue;
    const d = istDate(raw[0]);
    (m.get(d) ?? m.set(d, []).get(d)!).push(toBar(raw));
  }
  sessions.set(s, m);
  daily.set(s, IX[s].day.map(toBar));
}
const vixByDate = new Map(IX.VIX.day.map((b) => [istDate(b[0]), b[4]]));
const vixDates = [...vixByDate.keys()].sort();
const tradingDays = new Set(daily.get("NIFTY")!.map((b) => istDate(b.t)));
const lastKnown = [...tradingDays].sort().at(-1)!;
const days = [...sessions.get("NIFTY")!.keys()].filter((d) => d >= PERIODS.train[0] && d <= PERIODS.oos[1] && sessions.get("NIFTY")!.get(d)!.length >= 70 && (sessions.get("SENSEX")!.get(d)?.length ?? 0) >= 70).sort();

function lotSize(sym: Sym, d: string): number {
  if (sym === "NIFTY") return d < "2024-11-20" ? 25 : d < "2025-12-31" ? 75 : 65;
  return d < "2024-11-20" ? 10 : 20;
}
function expiryWeekday(sym: Sym, d: string): number {
  if (sym === "NIFTY") return d <= "2025-08-31" ? 4 : 2;
  return d <= "2024-12-31" ? 5 : d <= "2025-08-31" ? 2 : 4;
}
/** The first weekly expiry after `d` (V1 rule), moved to the previous trading day on a holiday. */
function expiryAfter(sym: Sym, d: string): string {
  const day = new Date(`${d}T00:00:00Z`);
  for (let i = 1; i < 30; i++) {
    const c = new Date(day.getTime() + i * 86_400_000);
    const key = c.toISOString().slice(0, 10);
    if (c.getUTCDay() !== expiryWeekday(sym, key)) continue;
    if (key > lastKnown || tradingDays.has(key)) return key;
    for (let j = 1; j < 5; j++) {
      const p = new Date(c.getTime() - j * 86_400_000).toISOString().slice(0, 10);
      if (p <= d) break;
      if (tradingDays.has(p)) return p;
    }
  }
  throw new Error(`no expiry after ${d}`);
}
const expiryCloseMs = (e: string) => Date.parse(`${e}T15:30:00+05:30`);
function priorVix(d: string, n: number): number[] {
  const i = vixDates.findIndex((x) => x >= d);
  const upto = i === -1 ? vixDates.length : i;
  return vixDates.slice(Math.max(0, upto - n), upto).map((x) => vixByDate.get(x)!);
}

// ---- model option prices -----------------------------------------------------------------------------------------
interface Pricer { mid(spot: number, t: number): number; delta(spot: number, t: number): number }
function modelPricer(sym: Sym, side: Side, strike: number, expiry: string, iv: number): Pricer {
  const ex = expiryCloseMs(expiry);
  const g = (spot: number, t: number) => blackScholes({ optionType: side, spot, strike, timeYears: Math.max((ex - t) / (365 * 86_400_000), 1 / (365 * 24 * 4)), iv, rate: RATE });
  return { mid: (s, t) => g(s, t)?.price ?? 0, delta: (s, t) => g(s, t)?.delta ?? 0 };
}
const askOf = (mid: number) => mid * (1 + SPREAD / 2) * (1 + SLIP);
const bidOf = (mid: number) => mid * (1 - SPREAD / 2) * (1 - SLIP);

// ---- shared day context ----------------------------------------------------------------------------------------------
interface DayCtx { sym: Sym; date: string; bars: Bar[]; dayOpen: number; history: Bar[]; daily: Bar[]; vix: number[]; iv: number; expiry: string; lot: number }
const ctxCache = new Map<string, DayCtx>();
function dayCtx(sym: Sym, date: string): DayCtx | null {
  const key = `${sym}|${date}`;
  if (ctxCache.has(key)) return ctxCache.get(key)!;
  const bars = sessions.get(sym)!.get(date);
  const vix = priorVix(date, 30);
  if (!bars || bars.length < 70 || istMin(bars[0].t) !== 555 || vix.length < 20) return null;
  const all = [...sessions.get(sym)!.entries()].filter(([d]) => d < date).sort(([a], [b]) => (a < b ? -1 : 1)).slice(-6).flatMap(([, b]) => b);
  const ctx: DayCtx = { sym, date, bars, dayOpen: bars[0].o, history: all.slice(-400), daily: daily.get(sym)!.filter((b) => istDate(b.t) < date).slice(-60), vix, iv: (vix.at(-1)! / 100) * IV_RATIO[sym], expiry: expiryAfter(sym, date), lot: lotSize(sym, date) };
  ctxCache.set(key, ctx);
  return ctx;
}
const sessionAvg = (bars: Bar[], k: number) => bars.slice(0, k + 1).reduce((s, b) => s + b.c, 0) / (k + 1);

// ---- trade record -----------------------------------------------------------------------------------------------------
interface Trade {
  variant: string; sym: Sym; date: string; period: Period; side: Side; checkpoint: string; entryTime: string; exitTime: string; rule: string; reason: string;
  strike: number; expiry: string; qty: number; entry: number; exit: number; gross: number; charges: number; net: number; mfe: number; mae: number; regime: Regime; research: boolean;
}

/** Walk bars after the entry bar; `decide` returns the exit (or null) for each bar. */
function walk(ctx: DayCtx, k0: number, side: Side, pricer: Pricer, decide: (j: number, q: { bidOpen: number; bidClose: number; bidBest: number; bidWorst: number; best: number; adverse: number; tEnd: number }) => { rule: string; reason: string; price: number } | null) {
  let mfe = -Infinity, mae = Infinity;
  for (let j = k0 + 1; j < ctx.bars.length; j++) {
    const b = ctx.bars[j], tEnd = b.t + 5 * MIN;
    const best = side === "CE" ? b.h : b.l, adverse = side === "CE" ? b.l : b.h;
    const q = { bidOpen: bidOf(pricer.mid(b.o, b.t)), bidClose: bidOf(pricer.mid(b.c, tEnd)), bidBest: bidOf(pricer.mid(best, tEnd)), bidWorst: bidOf(pricer.mid(adverse, tEnd)), best, adverse, tEnd };
    const hit = decide(j, q);
    if (!hit || hit.rule !== "TIME") { mfe = Math.max(mfe, q.bidBest); mae = Math.min(mae, q.bidWorst); }
    if (hit) return { ...hit, j, mfe: Math.max(mfe, hit.price), mae: Math.min(mae, hit.price) };
  }
  return null;
}

function record(variant: string, ctx: DayCtx, k: number, side: Side, strike: number, qty: number, entry: number, out: { rule: string; reason: string; price: number; j: number; mfe: number; mae: number }, research = false): Trade {
  const charges = roundTripCharges(entry, out.price, qty);
  const gross = (out.price - entry) * qty;
  return {
    variant, sym: ctx.sym, date: ctx.date, period: periodOf(ctx.date), side, checkpoint: hhmm(istMin(ctx.bars[k].t)), entryTime: hhmm(istMin(ctx.bars[k].t) + 5), exitTime: hhmm(istMin(ctx.bars[out.j].t) + (out.rule === "TIME" ? 0 : 5)),
    rule: out.rule, reason: out.reason, strike, expiry: ctx.expiry, qty, entry: r2(entry), exit: r2(out.price), gross: r2(gross), charges: r2(charges), net: r2(gross - charges),
    mfe: r2((out.mfe - entry) * qty), mae: r2((out.mae - entry) * qty), regime: detectRegime({ dayOpen: ctx.dayOpen, price: ctx.bars[k].c, session: ctx.bars.slice(0, k + 1), daily: ctx.daily, vixCloses: ctx.vix }, momentumV2Config()).regime, research,
  };
}

// ---- V1: production functions ----------------------------------------------------------------------------------------
function runV1(): Trade[] {
  const trades: Trade[] = [];
  for (const date of days) for (const sym of SYMS) {
    const ctx = dayCtx(sym, date);
    if (!ctx) continue;
    let freeFrom = 0;
    for (let k = 0; k < ctx.bars.length; k++) {
      const cp = istMin(ctx.bars[k].t);
      if (!MOMENTUM_CHECKPOINTS.includes(cp)) continue;
      const tDec = ctx.bars[k].t + 5 * MIN;
      if (tDec < freeFrom) continue;
      const closes = ctx.bars.slice(0, k + 1).map((b) => b.c);
      const sig = middayMomentumSignal({ dayOpen: ctx.dayOpen, price: ctx.bars[k].c, closes, minutes: cp + 5 });
      if (!sig) continue;
      const strike = Math.round(ctx.bars[k].c / STEP[sym]) * STEP[sym];
      const pricer = modelPricer(sym, sig.optionType, strike, ctx.expiry, ctx.iv);
      const entry = askOf(pricer.mid(ctx.bars[k].c, tDec));
      let peakGain = 0;
      const out = walk(ctx, k, sig.optionType, pricer, (j, q) => {
        const minutes = istMin(ctx.bars[j].t);
        if (middayMomentumExit(sig, null, minutes) !== null) return { rule: "TIME", reason: "time exit 15:15", price: q.bidOpen };
        if (middayMomentumExit(sig, q.adverse, minutes)) {
          const b = ctx.bars[j];
          const gapped = sig.optionType === "CE" ? b.o <= sig.stop : b.o >= sig.stop;
          return { rule: "INDEX_STOP", reason: `index passed ${sig.stop}`, price: gapped ? q.bidOpen : bidOf(pricer.mid(sig.stop, q.tEnd)) };
        }
        if (middayMomentumExit(sig, null, minutes, q.bidBest / entry - 1, null)) return { rule: "BOOK_PROFIT", reason: "option up 50%", price: entry * 1.5 };
        peakGain = Math.max(peakGain, q.bidBest / entry - 1);
        if (middayMomentumExit(sig, null, minutes, q.bidClose / entry - 1, peakGain)) return { rule: "V1_GAIN_LOCK", reason: "gain lock", price: q.bidClose };
        return null;
      });
      if (!out) continue;
      trades.push(record("V1", ctx, k, sig.optionType, strike, ctx.lot, entry, out));
      freeFrom = ctx.bars[out.j].t + 5 * MIN;
    }
  }
  return trades;
}

// ---- V2 engine ---------------------------------------------------------------------------------------------------------
interface Rejection { sym: Sym; date: string; checkpoint: string; v1Signal: Side | null; classification: string; reasons: string[]; category: string }
interface V2Run { trades: Trade[]; research: Trade[]; assessments: { READY: number; WATCH: number; EMERGING: number; AVOID: number }; rejections: Rejection[]; v1Signals: number; book: RiskBook }

function categoryOf(a: EntryAssessment): string {
  const r = a.reasons.join(" | ");
  if (/loss limit/.test(r)) return "loss limit";
  if (/already .* entry today/.test(r)) return "one trade a day (no re-entry)";
  if (/still open/.test(r)) return "position already open (no averaging)";
  if (/regime/.test(r)) return "regime";
  if (/multi-timeframe/.test(r)) return "multi-timeframe";
  if (/breakout|broken|broke|chasing|rejected the move/.test(r)) return "breakout";
  return "other";
}

function modelChain(ctx: DayCtx, side: Side, spot: number, t: number): OptionQuote[] {
  const atm = Math.round(spot / STEP[ctx.sym]) * STEP[ctx.sym];
  const out: OptionQuote[] = [];
  for (let i = -3; i <= 3; i++) {
    const strike = atm + i * STEP[ctx.sym];
    const p = modelPricer(ctx.sym, side, strike, ctx.expiry, ctx.iv);
    const mid = p.mid(spot, t);
    if (!(mid > 0)) continue;
    // Liquidity, IV-vs-ATM and premium behaviour are unknown in the model - given as passing (checked on real days only).
    out.push({ strike, optionType: side, expiry: ctx.expiry, lotSize: ctx.lot, bid: mid * (1 - SPREAD / 2), ask: mid * (1 + SPREAD / 2), ltp: mid, iv: ctx.iv, delta: p.delta(spot, t), oi: 1e12, volume: 1e12, quotedAt: t });
  }
  return out;
}

function runV2(label: string, cfg: MomentumV2Config, only?: (d: string) => boolean): V2Run {
  let book = emptyBook(cfg);
  const run: V2Run = { trades: [], research: [], assessments: { READY: 0, WATCH: 0, EMERGING: 0, AVOID: 0 }, rejections: [], v1Signals: 0, book };
  for (const date of days) {
    if (only && !only(date)) continue;
    book = expireSuspension(book, date);
    const ctxs = SYMS.map((s) => dayCtx(s, date)).filter((c): c is DayCtx => c !== null);
    if (ctxs.length === 0) continue;
    const open = new Map<Sym, { pos: V2Position; k: number; strike: number; pricer: Pricer; research: boolean; id: string; mfe: number; mae: number }>();
    const nBars = Math.min(...ctxs.map((c) => c.bars.length));
    for (let k = 0; k < nBars; k++) {
      // exits on bar k
      for (const [sym, o] of [...open.entries()]) {
        const ctx = ctxs.find((c) => c.sym === sym)!;
        if (k <= o.k) continue;
        const b = ctx.bars[k], tEnd = b.t + 5 * MIN, minutes = istMin(b.t);
        const best = o.pos.side === "CE" ? b.h : b.l, adverse = o.pos.side === "CE" ? b.l : b.h;
        const bid = (s: number, t: number) => bidOf(o.pricer.mid(s, t));
        const gapped = o.pos.side === "CE" ? b.o <= o.pos.indexStop : b.o >= o.pos.indexStop;
        const res = evaluateExit(o.pos, {
          minutes, premium: minutes >= cfg.base.timeExit ? bid(b.o, b.t) : bid(b.c, tEnd), premiumHigh: bid(best, tEnd), premiumLow: bid(adverse, tEnd), index: b.c, indexAdverse: adverse,
          premiumAtIndexStop: gapped ? bid(b.o, b.t) : bid(o.pos.indexStop, tEnd), barClose: { close: b.c, sessionAverage: sessionAvg(ctx.bars, k) },
        }, cfg);
        if (!res.exit || res.exit.rule !== "TIME") { o.mfe = Math.max(o.mfe, bid(best, tEnd)); o.mae = Math.min(o.mae, bid(adverse, tEnd)); }
        o.pos = res.position;
        if (!res.exit) continue;
        const t = record(label, ctx, o.k, o.pos.side, o.strike, o.pos.qty, o.pos.entry, { ...res.exit, j: k, mfe: Math.max(o.mfe, res.exit.price), mae: Math.min(o.mae, res.exit.price) }, o.research);
        if (o.research) { run.research.push(t); book = recordResearchClose({ ...book, open: book.open.filter((x) => x.id !== o.id) }, { id: o.id, date, net: t.net }, cfg); }
        else { run.trades.push(t); book = recordExecutedClose(book, { id: o.id, date, net: t.net }, cfg); }
        open.delete(sym);
      }
      // entries at a checkpoint bar's close
      const assessed: Array<{ a: EntryAssessment; ctx: DayCtx }> = [];
      for (const ctx of ctxs) {
        const cp = istMin(ctx.bars[k].t);
        if (!cfg.base.checkpoints.includes(cp)) continue;
        const price = ctx.bars[k].c;
        const gate = entryRiskBlock(book, date, ctx.sym, cfg);
        const a = assessEntry({ symbol: ctx.sym, minutes: cp + cfg.base.entryDelay, dayOpen: ctx.dayOpen, price, session: ctx.bars.slice(0, k + 1), history: ctx.history, daily: ctx.daily, vixCloses: ctx.vix, risk: gate }, cfg);
        if (!a) continue;
        run.assessments[a.classification] += 1;
        if (a.v1Signal) run.v1Signals += 1;
        if (a.classification === "READY") assessed.push({ a, ctx });
        else if (a.v1Signal) run.rejections.push({ sym: ctx.sym, date, checkpoint: hhmm(cp), v1Signal: a.v1Signal, classification: a.classification, reasons: a.reasons, category: categoryOf(a) });
      }
      assessed.sort((x, y) => y.a.confidence - x.a.confidence);
      for (const { a, ctx } of cfg.rules.oneTradePerDay ? assessed.slice(0, 1) : assessed) {
        const cp = istMin(ctx.bars[k].t);
        const side = a.side!, spot = ctx.bars[k].c, tDec = ctx.bars[k].t + 5 * MIN;
        const reject = (category: string, why: string[]) => run.rejections.push({ sym: ctx.sym, date, checkpoint: hhmm(cp), v1Signal: a.v1Signal, classification: "READY", reasons: why, category });
        const choice = selectContract({ quotes: modelChain(ctx, side, spot, tDec), side, spot, step: STEP[ctx.sym], now: tDec, today: date }, cfg);
        if (!choice.contract) { reject("contract", choice.checks.map((c) => c.detail)); continue; }
        const strike = choice.contract.strike;
        const pricer = modelPricer(ctx.sym, side, strike, ctx.expiry, ctx.iv);
        const entry = askOf(pricer.mid(spot, tDec));
        const sizing = lotsFor(entry, ctx.lot, roundTripCharges(entry, entry, ctx.lot), cfg);
        if (cfg.rules.capitalRiskStop && sizing.lots < 1) { reject("sizing", [sizing.reason]); continue; }
        const id = `${label}|${date}|${ctx.sym}|${hhmm(cp)}`;
        const research = !a.executable;
        book = recordEntry(book, date, id, ctx.sym, true);
        const pos = openPosition({ side, qty: ctx.lot, entry, charges: roundTripCharges(entry, entry, ctx.lot), minutes: cp + 5, indexStop: a.indexStop! }, cfg);
        open.set(ctx.sym, { pos, k, strike, pricer, research, id, mfe: entry, mae: entry });
      }
    }
    if (open.size) throw new Error(`position left open on ${date}`);
  }
  run.book = book;
  return run;
}

// ---- statistics --------------------------------------------------------------------------------------------------------
function stats(ts: Trade[]) {
  const net = ts.map((t) => t.net);
  const won = net.filter((v) => v > 0), lost = net.filter((v) => v <= 0);
  let peak = 0, cum = 0, dd = 0, run = 0, maxRun = 0;
  for (const v of net) { cum += v; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); run = v <= 0 ? run + 1 : 0; maxRun = Math.max(maxRun, run); }
  const sum = (xs: number[]) => xs.reduce((s, v) => s + v, 0);
  const gl = -sum(lost);
  return {
    trades: ts.length, wins: won.length, losses: lost.length, winRate: ts.length ? r2((100 * won.length) / ts.length) : null,
    gross: Math.round(sum(ts.map((t) => t.gross))), charges: Math.round(sum(ts.map((t) => t.charges))), net: Math.round(sum(net)),
    profitFactor: gl > 0 ? r2(sum(won) / gl) : null, avg: ts.length ? Math.round(sum(net) / ts.length) : null, avgWin: won.length ? Math.round(sum(won) / won.length) : null, avgLoss: lost.length ? Math.round(sum(lost) / lost.length) : null,
    maxDrawdown: Math.round(dd), maxConsecutiveLosses: maxRun,
    avgMfe: ts.length ? Math.round(sum(ts.map((t) => t.mfe)) / ts.length) : null, avgMae: ts.length ? Math.round(sum(ts.map((t) => t.mae)) / ts.length) : null,
    profitSurrendered: Math.round(sum(ts.map((t) => Math.max(0, t.mfe - t.gross)))),
  };
}
type Stats = ReturnType<typeof stats>;
const byKey = <K extends string>(ts: Trade[], key: (t: Trade) => K) => { const m: Record<string, Trade[]> = {}; for (const t of ts) (m[key(t)] ??= []).push(t); return Object.fromEntries(Object.entries(m).sort().map(([k, v]) => [k, stats(v)])); };
function summary(ts: Trade[]) {
  return { all: stats(ts), periods: { train: stats(ts.filter((t) => t.period === "train")), validation: stats(ts.filter((t) => t.period === "validation")), oos: stats(ts.filter((t) => t.period === "oos")) }, regimes: byKey(ts, (t) => t.regime), months: byKey(ts, (t) => t.date.slice(0, 7)), symbols: byKey(ts, (t) => t.sym), exits: byKey(ts, (t) => t.rule) };
}

// ---- 1. production records -------------------------------------------------------------------------------------------
function reconcileProduction() {
  const raw = JSON.parse(readFileSync(path.join(DIR, "prod", "trades_1.json"), "utf8"));
  const items: any[] = raw.data?.items ?? raw.items ?? raw.data ?? raw;
  const rows = items.map((t) => {
    const leg = t.legs?.[0] ?? {};
    const entry = t.entryFills?.[0]?.price ?? leg.entryPrice;
    const exits: any[] = t.exits ?? [];
    const qtyPerLot = t.lotSize;
    // Every leg: a bought leg gains (exit - entry), a sold leg (entry - exit).
    const legEntry = (i: number) => t.entryFills?.find((f: any) => f.index === i)?.price ?? t.legs?.[i]?.entryPrice ?? 0;
    const gross = exits.reduce((s, e) => s + (e.fills ?? []).reduce((g: number, f: any) => g + (t.legs?.[f.index]?.action === "SELL" ? legEntry(f.index) - f.price : f.price - legEntry(f.index)), 0) * e.lots * qtyPerLot, 0);
    const charges = exits.reduce((s, e) => s + (e.charges ?? 0), 0);
    const netRecorded = exits.reduce((s, e) => s + (e.net ?? 0), 0);
    return {
      id: t.id, source: t.sourceStrategy ?? "OTHER", sym: t.underlyingSymbol, strike: leg.strike, side: leg.optionType, expiry: t.expiry, enteredAt: t.enteredAt, closedAt: t.closedAt,
      entryIst: t.enteredAt ? `${istDate(Date.parse(t.enteredAt))} ${hhmm(istMin(Date.parse(t.enteredAt)))}` : null, entry, exit: exits[0]?.fills?.[0]?.price ?? null, lots: t.lots, lotSize: t.lotSize,
      grossRecomputed: r2(gross), grossRecorded: r2(exits.reduce((s, e) => s + (e.gross ?? 0), 0)), charges: r2(charges), chargesEstimate: t.chargesEstimate, net: r2(netRecorded), realizedPnl: t.realizedPnl,
      peakPnl: t.peakPnl, troughPnl: t.troughPnl, reason: t.closeReason, status: t.status, rulesetVersion: t.rulesetVersion,
      checks: { grossMatches: Math.abs(gross - exits.reduce((s, e) => s + (e.gross ?? 0), 0)) < 1, netEqualsGrossMinusCharges: Math.abs(netRecorded - (exits.reduce((s, e) => s + (e.gross ?? 0), 0) - charges)) < 1, netEqualsRealized: t.realizedPnl === null || Math.abs(netRecorded - t.realizedPnl) < 1, chargesMatchEstimate: t.chargesEstimate === null || Math.abs(charges - t.chargesEstimate) < 1 },
    };
  }).sort((a, b) => String(a.enteredAt).localeCompare(String(b.enteredAt)));
  const closed = rows.filter((r) => r.status === "CLOSED");
  const asTrades = (rs: typeof rows): Trade[] => rs.map((r) => ({ variant: "PROD", sym: r.sym, date: r.entryIst!.slice(0, 10), period: "oos", side: r.side, checkpoint: "", entryTime: r.entryIst!.slice(11), exitTime: "", rule: r.reason ?? "", reason: r.reason ?? "", strike: r.strike, expiry: r.expiry, qty: r.lots * r.lotSize, entry: r.entry, exit: r.exit, gross: r.grossRecorded, charges: r.charges, net: r.net, mfe: r.peakPnl ?? 0, mae: r.troughPnl ?? 0, regime: "SIDEWAYS", research: false }) as Trade);
  const month = JSON.parse(readFileSync(path.join(DIR, "prod", "month.json"), "utf8"));
  const dailyRep: any[] = month.data?.report?.daily ?? [];
  const decRecorded = closed.filter((r) => r.entryIst!.startsWith("2026-12"));
  return {
    rows, open: rows.filter((r) => r.status !== "CLOSED").length,
    bySource: Object.fromEntries([...new Set(closed.map((r) => r.source))].map((s) => [s, { all: stats(asTrades(closed.filter((r) => r.source === s))), months: byKey(asTrades(closed.filter((r) => r.source === s)), (t) => t.date.slice(0, 7)) }])),
    total: stats(asTrades(closed)),
    checksFailed: rows.filter((r) => Object.values(r.checks).some((v) => !v)).map((r) => ({ id: r.id, checks: r.checks })),
    decemberVsAppReport: { tradesFromRecords: decRecorded.length, netFromRecords: r2(decRecorded.reduce((s, r) => s + r.net, 0)), chargesFromRecords: r2(decRecorded.reduce((s, r) => s + r.charges, 0)), appReportClosedTrades: dailyRep.reduce((s, d) => s + d.closedTrades, 0), appReportNet: r2(dailyRep.reduce((s, d) => s + d.netPnl, 0)), appReportCharges: r2(dailyRep.reduce((s, d) => s + d.charges, 0)) },
  };
}

// ---- 4. real option quotes --------------------------------------------------------------------------------------------
type RQ = [number, number | null, number | null, number | null, number | null, number | null, number | null, number | null];
function realReplay(v2Configs: Record<string, MomentumV2Config>) {
  const OPT = JSON.parse(readFileSync(path.join(DIR, "options.json"), "utf8")).contracts as Record<string, { u: Sym; k: number; t: Side; e: string; lot: number; q: RQ[] }>;
  const realDays = [...new Set(Object.values(OPT).flatMap((c) => c.q.map((q) => istDate(q[0]))))].filter((d) => d <= PERIODS.oos[1] && sessions.get("NIFTY")!.get(d)?.length === 75).sort();
  // The latest quote at or before t, only if it is from the last 90 seconds (never an earlier day's / stale quote).
  const quoteAt = (c: { q: RQ[] }, t: number) => { let lo = 0, hi = c.q.length - 1, r: RQ | null = null; while (lo <= hi) { const m = (lo + hi) >> 1; if (c.q[m][0] <= t) { r = c.q[m]; lo = m + 1; } else hi = m - 1; } return r && t - r[0] <= 90_000 ? r : null; };
  const out: Record<string, unknown> = { days: realDays };
  const trades: Trade[] = [];
  const decisions: unknown[] = [];
  const v2TradedOn = new Set<string>();
  const variantsReal = ["V1", ...Object.keys(v2Configs)];
  for (const date of realDays) for (const sym of SYMS) {
    const ctx = dayCtx(sym, date);
    if (!ctx) continue;
    const contracts = Object.values(OPT).filter((c) => c.u === sym && c.q.some((q) => istDate(q[0]) === date));
    for (const variant of variantsReal) {
      const cfgV2 = v2Configs[variant] ?? null;
      let freeFrom = 0, traded = false;
      for (let k = 0; k < ctx.bars.length; k++) {
        const cp = istMin(ctx.bars[k].t);
        if (!MOMENTUM_CHECKPOINTS.includes(cp)) continue;
        const tDec = ctx.bars[k].t + 5 * MIN;
        if (tDec < freeFrom || (cfgV2 && (traded || v2TradedOn.has(`${variant}|${date}`)))) continue;
        const spot = ctx.bars[k].c;
        let side: Side | null = null, indexStop = 0, a: EntryAssessment | null = null;
        if (variant === "V1") {
          const sig = middayMomentumSignal({ dayOpen: ctx.dayOpen, price: spot, closes: ctx.bars.slice(0, k + 1).map((b) => b.c), minutes: cp + 5 });
          if (sig) { side = sig.optionType; indexStop = sig.stop; }
        } else {
          a = assessEntry({ symbol: sym, minutes: cp + 5, dayOpen: ctx.dayOpen, price: spot, session: ctx.bars.slice(0, k + 1), history: ctx.history, daily: ctx.daily, vixCloses: ctx.vix, risk: { blocked: false, researchOnly: false, reasons: [] } }, cfgV2!);
          if (a) decisions.push({ variant, date, sym, checkpoint: hhmm(cp), classification: a.classification, side: a.side, regime: a.regime, confidence: a.confidence, reasons: a.reasons });
          if (a?.classification === "READY") { side = a.side; indexStop = a.indexStop!; }
        }
        if (!side) continue;
        const quotes: OptionQuote[] = contracts.filter((c) => c.t === side).map((c) => { const q = quoteAt(c, tDec), qb = quoteAt(c, tDec - 15 * MIN); return q ? <OptionQuote>{ strike: c.k, optionType: c.t, expiry: c.e, lotSize: c.lot, bid: q[1], ask: q[2], ltp: q[3], iv: q[4], delta: q[5], oi: q[6], volume: q[7], quotedAt: q[0], midBefore: qb && qb[1] && qb[2] ? (qb[1] + qb[2]) / 2 : null } : null; }).filter((x): x is OptionQuote => x !== null);
        const cfgPick = cfgV2 ?? momentumV2Config({ rules: { ...NO_RULES } });
        const choice = selectContract({ quotes, side, spot, step: STEP[sym], now: tDec, today: date }, cfgPick);
        if (cfgV2) decisions.push({ variant, date, sym, checkpoint: hhmm(cp), contract: choice.contract ? `${choice.contract.strike} ${side} ${choice.contract.expiry} ask ${choice.contract.ask}` : null, rejected: choice.rejected.slice(0, 7) });
        if (!choice.contract || !choice.contract.ask) continue;
        const c = contracts.find((x) => x.k === choice.contract!.strike && x.t === side && x.e === choice.contract!.expiry)!;
        const entry = choice.contract.ask * (1 + SLIP);
        const qty = c.lot;
        const bidIn = (t0: number, t1: number) => c.q.filter((q) => q[0] > t0 && q[0] <= t1 && q[1]).map((q) => q[1]! * (1 - SLIP));
        const cfgX = cfgV2 ?? momentumV2Config({ rules: { ...NO_RULES }, label: "v1-real" });
        let pos = openPosition({ side, qty, entry, charges: roundTripCharges(entry, entry, qty), minutes: cp + 5, indexStop }, cfgX);
        let mfe = entry, mae = entry, done: { rule: string; reason: string; price: number; j: number } | null = null;
        for (let j = k + 1; j < ctx.bars.length && !done; j++) {
          const b = ctx.bars[j], bids = bidIn(b.t, b.t + 5 * MIN);
          if (!bids.length) continue;
          const close = bids.at(-1)!, hi = Math.max(...bids), lo = Math.min(...bids), open = bidIn(b.t - MIN, b.t + MIN)[0] ?? close;
          const minutes = istMin(b.t);
          const res = evaluateExit(pos, { minutes, premium: minutes >= cfgX.base.timeExit ? open : close, premiumHigh: hi, premiumLow: lo, index: b.c, indexAdverse: side === "CE" ? b.l : b.h, barClose: { close: b.c, sessionAverage: sessionAvg(ctx.bars, j) } }, cfgX);
          pos = res.position;
          if (!res.exit || res.exit.rule !== "TIME") { mfe = Math.max(mfe, hi); mae = Math.min(mae, lo); }
          if (res.exit) done = { ...res.exit, j };
        }
        if (!done) continue;
        const t = record(`${variant}-real`, ctx, k, side, choice.contract.strike, qty, entry, { ...done, mfe: Math.max(mfe, done.price), mae: Math.min(mae, done.price) });
        t.expiry = choice.contract.expiry;
        trades.push(t);
        freeFrom = ctx.bars[done.j].t + 5 * MIN;
        traded = true;
        if (cfgV2) v2TradedOn.add(`${variant}|${date}`);
      }
    }
  }
  return { ...out, trades, byVariant: Object.fromEntries(variantsReal.map((v) => [v, stats(trades.filter((t) => t.variant === `${v}-real`))])), decisions };
}

// ---- run -------------------------------------------------------------------------------------------------------------
const t0 = Date.now();
const results: Record<string, unknown> = { generatedAt: new Date().toISOString(), days: { first: days[0], last: days.at(-1), sessions: days.length }, assumptions: { IV_RATIO, SPREAD, SLIP, RATE } };
results.production = reconcileProduction();

const v1 = runV1();
const paper = (rules: Partial<MomentumV2Rules>, label: string) => momentumV2Config({ mode: "PAPER", rules: { ...NO_RULES, ...rules }, label });
const sanity = runV2("V2-all-off", paper({}, "all-off"));
const same = sanity.trades.length === v1.length && sanity.trades.every((t, i) => t.date === v1[i].date && t.sym === v1[i].sym && t.side === v1[i].side && Math.abs(t.net - v1[i].net) < 1);
const v1Sorted = [...v1].sort((a, b) => (a.date + a.entryTime + a.sym).localeCompare(b.date + b.entryTime + b.sym));
const offSorted = [...sanity.trades].sort((a, b) => (a.date + a.entryTime + a.sym).localeCompare(b.date + b.entryTime + b.sym));
const sameSorted = offSorted.length === v1Sorted.length && offSorted.every((t, i) => t.date === v1Sorted[i].date && t.sym === v1Sorted[i].sym && t.side === v1Sorted[i].side && Math.abs(t.net - v1Sorted[i].net) < 1);
results.sanity = { v1Trades: v1.length, allOffTrades: sanity.trades.length, identical: same || sameSorted, v1Net: Math.round(v1.reduce((s, t) => s + t.net, 0)), allOffNet: Math.round(sanity.trades.reduce((s, t) => s + t.net, 0)) };
console.log("sanity", results.sanity);

// ---- V2.3 AP-06: AP-20 slippage non-monotonicity study (AP_SLIP_STUDY=1). Two FROZEN AP-20 compositions (the one
// selected at <= 0.3% slippage and the one selected at 0.5-1%) so cost is the only thing that changes.
//   Test A (fixed trades): this run's trades re-costed at every slippage level - identical entries/exits/quantities.
//   Test B (full replay):  this run itself at MV2_SLIP - costs may change entries, stops, sizing and later trades.
// Writes storage/v23/ap06-slip-study-slip<SLIP>.json; never overwrites the AP experiment files.
if (process.env.AP_SLIP_STUDY === "1") {
  const base = momentumV2Config().exits;
  const baseRisk = momentumV2Config().risk;
  const frozen: Record<string, { rules: Partial<MomentumV2Rules>; exits?: Partial<MomentumV2Config["exits"]>; risk?: Partial<MomentumV2Config["risk"]> }> = {
    "AP-20-A (AP-12 + AP-16@50% + AP-17@15m + AP-18@std)": { rules: { breakout: true, premiumStop: true, momentumFailureExit: true, capitalRiskStop: true, lossLimits: true }, exits: { premiumStop: 0.5, momentumFailureBars: 3 } },
    "AP-20-B (AP-12 + AP-17@15m + AP-18@std)": { rules: { breakout: true, momentumFailureExit: true, capitalRiskStop: true, lossLimits: true }, exits: { momentumFailureBars: 3 } },
  };
  const levels = [0, 0.0025, 0.005, 0.01, 0.02];
  const out: Record<string, unknown> = { generatedAt: new Date().toISOString(), slippagePerSide: SLIP, spread: SPREAD, sessions: days.length, levels };
  for (const [name, f] of Object.entries(frozen)) {
    const cfg = momentumV2Config({ mode: "PAPER", rules: { ...NO_RULES, ...f.rules }, label: name.replace(/[^a-z0-9]+/gi, "-"), exits: { ...base, ...(f.exits ?? {}) }, risk: { ...baseRisk, ...(f.risk ?? {}) } });
    const run = runV2(name, cfg);
    const trades = run.trades;
    const key = (t: Trade) => `${t.date}|${t.sym}|${t.entryTime}|${t.side}|${t.strike}`;
    // Test A: re-cost the SAME trades. entry = mid x (1 + SPREAD/2)(1 + s); exit = mid x (1 - SPREAD/2)(1 - s).
    const testA = levels.map((s) => {
      let gross = 0, charges = 0, exec = 0;
      for (const t of trades) {
        const entryMid = t.entry / ((1 + SPREAD / 2) * (1 + SLIP)), exitMid = t.exit / ((1 - SPREAD / 2) * (1 - SLIP));
        const e = entryMid * (1 + SPREAD / 2) * (1 + s), x = exitMid * (1 - SPREAD / 2) * (1 - s);
        gross += (x - e) * t.qty; charges += roundTripCharges(e, x, t.qty);
        exec += (e - entryMid * (1 + SPREAD / 2)) * t.qty + (exitMid * (1 - SPREAD / 2) - x) * t.qty;
      }
      return { slippage: s, trades: trades.length, grossPnl: Math.round(gross), charges: Math.round(charges), executionCost: Math.round(exec), netPnl: Math.round(gross - charges), changedTrades: 0 };
    });
    out[name] = { configHash: configHash(cfg), testA, testB: { slippage: SLIP, ...stats(trades), tradeKeys: trades.map(key) } };
  }
  mkdirSync(path.join("storage", "v23"), { recursive: true });
  const file = path.join("storage", "v23", `ap06-slip-study-slip${SLIP}.json`);
  writeFileSync(file, JSON.stringify(out, null, 1));
  console.log("AP-06 slip study ->", file);
  process.exit(0);
}

// ---- Rulebook V2 / V2.2: AP-00..AP-11 and AP-12..AP-20 (AP_EXPERIMENTS=1)
if (process.env.AP_EXPERIMENTS === "1") {
  const base = momentumV2Config().exits;
  const baseRisk = momentumV2Config().risk;
  const betterAP = (x: Stats, b: Stats) => (x.net >= b.net && x.maxDrawdown <= 1.1 * b.maxDrawdown) || (x.net >= 0.9 * b.net && x.maxDrawdown <= 0.8 * b.maxDrawdown);
  const exp = (rules: Partial<MomentumV2Rules>, label: string, exits?: Partial<MomentumV2Config["exits"]>, risk?: Partial<MomentumV2Config["risk"]>) =>
    momentumV2Config({ mode: "PAPER", rules: { ...NO_RULES, ...rules }, label, ...(exits ? { exits: { ...base, ...exits } } : {}), ...(risk ? { risk: { ...baseRisk, ...risk } } : {}) });
  type Cand = { id: string; desc: string; rules: Partial<MomentumV2Rules>; exits?: Partial<MomentumV2Config["exits"]>; risk?: Partial<MomentumV2Config["risk"]> };
  const families: Record<string, Cand[]> = {
    "AP-01": [{ id: "AP-01", desc: "one trade per day", rules: { oneTradePerDay: true } }],
    "AP-02": [0.15, 0.2, 0.25, 0.3].map((x) => ({ id: `AP-02@${x * 100}%`, desc: `premium stop ${x * 100}%`, rules: { premiumStop: true }, exits: { premiumStop: x } })),
    "AP-03": [0.4, 0.5, 0.6, 0.65, 0.75].map((x) => ({ id: `AP-03@${x * 100}%`, desc: `profit retention ${x * 100}% (arm +10%)`, rules: { trailing: true }, exits: { trailMode: "PROFIT_RETENTION" as const, retention: x, retentionArm: 0.1 } })),
    "AP-04": [{ id: "AP-04", desc: "market-regime filter", rules: { regime: true } }],
    "AP-05": [1, 2, 3, 6].map((n) => ({ id: `AP-05@${n * 5}m`, desc: `early failure exit after ${n * 5} min against`, rules: { momentumFailureExit: true }, exits: { momentumFailureBars: n } })),
    "AP-06": [{ id: "AP-06", desc: "contract selection filters", rules: { contractFilters: true } }],
    "AP-07": [{ id: "AP-07", desc: "breakout confirmation + extension (chase) limit", rules: { breakout: true } }],
    "AP-08": [{ id: "AP-08", desc: "capital-risk stop + loss limits", rules: { capitalRiskStop: true, lossLimits: true } }],
  };
  const extra: Cand[] = [
    { id: "AP-03L", desc: "V2 tiered premium give-back trailing (reference)", rules: { trailing: true } },
    { id: "AP-05S", desc: "stale-trade time stop", rules: { staleTimeStop: true } },
    { id: "AP-09", desc: "all mandatory risk rules", rules: Object.fromEntries(MANDATORY_RULES.map((r) => [r, true])) },
    { id: "AP-10", desc: "existing complete V2", rules: { ...ALL_RULES_ON } },
  ];
  const ap: Record<string, { desc: string; run: V2Run; cand?: Cand; cfg: MomentumV2Config }> = {};
  for (const c of [...Object.values(families).flat(), ...extra]) {
    const cfg = exp(c.rules, c.id.replace(/[^a-z0-9]+/gi, "-"), c.exits, c.risk);
    ap[c.id] = { desc: c.desc, run: runV2(c.id, cfg), cand: c, cfg };
    process.stdout.write(".");
  }
  console.log();
  const inP = (p: Period) => (t: Trade) => t.period === p;
  const before = (d: string) => (t: Trade) => t.date < d;
  const rep: Record<string, Cand> = {};
  for (const [fam, cands] of Object.entries(families)) rep[fam] = [...cands].sort((x, y) => stats(ap[y.id].run.trades.filter(inP("train"))).net - stats(ap[x.id].run.trades.filter(inP("train"))).net)[0];
  const combine = (cs: Cand[], label: string) => {
    const rules = Object.assign({}, ...cs.map((c) => c.rules)) as Partial<MomentumV2Rules>;
    const exits = Object.assign({}, ...cs.map((c) => c.exits ?? {})) as Partial<MomentumV2Config["exits"]>;
    const risk = Object.assign({}, ...cs.map((c) => c.risk ?? {})) as Partial<MomentumV2Config["risk"]>;
    const cfg = exp(rules, label.replace(/[^a-z0-9]+/gi, "-"), Object.keys(exits).length ? exits : undefined, Object.keys(risk).length ? risk : undefined);
    return { run: runV2(label, cfg), cfg };
  };
  const pick = (pred: (t: Trade) => boolean) => Object.keys(families).filter((fam) => betterAP(stats(ap[rep[fam].id].run.trades.filter(pred)), stats(v1.filter(pred))));
  const selTrain = pick(inP("train")), selVal = pick(inP("validation"));
  const selected = selTrain.filter((f) => selVal.includes(f));
  const c11 = combine(selected.map((f) => rep[f]), "AP-11");
  ap["AP-11"] = { desc: `best validated combination: ${selected.map((f) => rep[f].id).join(" + ") || "none (no component passed)"}`, run: c11.run, cfg: c11.cfg };

  // V2.2 controlled experiments AP-12..AP-20 around AP-07 breakout confirmation baseline
  const boFamilies: Record<string, Cand[]> = {
    "AP-13": [{ id: "AP-13", desc: "Breakout + max 1 trade/day", rules: { breakout: true, oneTradePerDay: true }, risk: { maxTradesPerDay: 1 } }],
    "AP-14": [
      { id: "AP-14@max2", desc: "Breakout + controlled re-entry (max 2/day)", rules: { breakout: true, oneTradePerDay: true }, risk: { maxTradesPerDay: 2 } },
      { id: "AP-14@noLoss", desc: "Breakout + no re-entry after loss (max 2/day)", rules: { breakout: true, oneTradePerDay: true }, risk: { maxTradesPerDay: 2, reentryPolicy: "NO_REENTRY_AFTER_LOSS" } },
    ],
    "AP-15": [0.4, 0.5, 0.6, 0.65, 0.75].map((x) => ({ id: `AP-15@${x * 100}%`, desc: `Breakout + profit retention ${x * 100}%`, rules: { breakout: true, trailing: true, breakEven: true }, exits: { trailMode: "PROFIT_RETENTION" as const, retention: x, retentionArm: 0.1 } })),
    "AP-16": [0.15, 0.2, 0.25, 0.3, 0.4, 0.5].map((x) => ({ id: `AP-16@${x * 100}%`, desc: `Breakout + ${x * 100}% premium stop`, rules: { breakout: true, premiumStop: true }, exits: { premiumStop: x } })),
    "AP-17": [1, 2, 3, 6].map((n) => ({ id: `AP-17@${n * 5}m`, desc: `Breakout + early failure exit ${n * 5}m`, rules: { breakout: true, momentumFailureExit: true }, exits: { momentumFailureBars: n } })),
    "AP-18": [
      { id: "AP-18@mod", desc: "Breakout + capital risk (0.5% trade / 1.0% daily on ₹5L)", rules: { breakout: true, capitalRiskStop: true, lossLimits: true }, risk: { riskPerTradePct: 0.005, capitalRiskStopPct: 0.005, dailyLossPct: 0.01 } },
      { id: "AP-18@std", desc: "Breakout + capital risk (1.5% trade / 1.5% daily on ₹5L)", rules: { breakout: true, capitalRiskStop: true, lossLimits: true } },
    ],
    "AP-19": [{ id: "AP-19", desc: "Breakout + market-regime filter", rules: { breakout: true, regime: true } }],
  };
  const cfg12 = exp({ breakout: true }, "AP-12");
  ap["AP-12"] = { desc: "Breakout confirmation baseline", run: runV2("AP-12", cfg12), cand: { id: "AP-12", desc: "Breakout confirmation baseline", rules: { breakout: true } }, cfg: cfg12 };
  const ap12Trades = ap["AP-12"].run.trades;
  for (const c of Object.values(boFamilies).flat()) {
    const cfg = exp(c.rules, c.id.replace(/[^a-z0-9]+/gi, "-"), c.exits, c.risk);
    ap[c.id] = { desc: c.desc, run: runV2(c.id, cfg), cand: c, cfg };
    process.stdout.write("+");
  }
  console.log();
  const boRep: Record<string, Cand> = {};
  for (const [fam, cands] of Object.entries(boFamilies)) boRep[fam] = [...cands].sort((x, y) => stats(ap[y.id].run.trades.filter(inP("train"))).net - stats(ap[x.id].run.trades.filter(inP("train"))).net)[0];
  const pickBo = (pred: (t: Trade) => boolean) => Object.keys(boFamilies).filter((fam) => betterAP(stats(ap[boRep[fam].id].run.trades.filter(pred)), stats(ap12Trades.filter(pred))));
  const selBoTrain = pickBo(inP("train")), selBoVal = pickBo(inP("validation"));
  const selectedBo = selBoTrain.filter((f) => selBoVal.includes(f));
  const c20 = combine([{ id: "AP-12", desc: "Breakout baseline", rules: { breakout: true } }, ...selectedBo.map((f) => boRep[f])], "AP-20");
  ap["AP-20"] = { desc: `Breakout + supported: ${selectedBo.map((f) => boRep[f].id).join(" + ") || "none (baseline only)"}`, run: c20.run, cfg: c20.cfg };

  const wfFolds = [["2025-07-01", "2025-09-30"], ["2025-10-01", "2025-12-31"], ["2026-01-01", "2026-03-31"], ["2026-04-01", "2026-06-30"], ["2026-07-01", "2026-09-30"], ["2026-10-01", "2026-12-08"]];
  const comboRuns = new Map<string, V2Run>();
  const wfAP = wfFolds.map(([a, b]) => {
    const fams = pick(before(a));
    const key = fams.map((f) => rep[f].id).join("+") || "none";
    if (!comboRuns.has(key)) comboRuns.set(key, key === "none" ? ({ trades: v1 } as unknown as V2Run) : combine(fams.map((f) => rep[f]), `WF-${key}`).run);
    const inFold = (t: Trade) => t.date >= a && t.date <= b;
    return { fold: `${a}..${b}`, components: key, ap11: stats(comboRuns.get(key)!.trades.filter(inFold)), ap00: stats(v1.filter(inFold)) };
  });
  const wfBoRuns = new Map<string, V2Run>();
  const wfBo = wfFolds.map(([a, b]) => {
    const fams = pickBo(before(a));
    const key = fams.map((f) => boRep[f].id).join("+") || "AP-12";
    if (!wfBoRuns.has(key)) wfBoRuns.set(key, key === "AP-12" ? ap["AP-12"].run : combine([{ id: "AP-12", desc: "Breakout", rules: { breakout: true } }, ...fams.map((f) => boRep[f])], `WFBO-${key}`).run);
    const inFold = (t: Trade) => t.date >= a && t.date <= b;
    return { fold: `${a}..${b}`, components: key, ap20: stats(wfBoRuns.get(key)!.trades.filter(inFold)), ap12: stats(ap12Trades.filter(inFold)) };
  });

  const row = (ts: Trade[]) => ({ all: stats(ts), train: stats(ts.filter(inP("train"))), validation: stats(ts.filter(inP("validation"))), oos: stats(ts.filter(inP("oos"))), exits: byKey(ts, (t) => t.rule), novDec2026: { nov: stats(ts.filter((t) => t.date.startsWith("2026-11"))), dec: stats(ts.filter((t) => t.date.startsWith("2026-12"))) } });
  const table: Record<string, unknown> = { "AP-00": { desc: "V1 baseline", ...row(v1) } };
  for (const [id, x] of Object.entries(ap)) table[id] = { desc: x.desc, ...row(x.run.trades), researchTrades: x.run.research.length, rejected: x.run.rejections.length, suspendedAtEnd: x.run.book.suspended };
  const realAp = realReplay({ "AP-12": ap["AP-12"].cfg, "AP-13": ap["AP-13"].cfg, "AP-19": ap["AP-19"].cfg, "AP-20": ap["AP-20"].cfg });
  const oos11 = stats(ap["AP-11"].run.trades.filter(inP("oos"))), oos00 = stats(v1.filter(inP("oos")));
  const oos20 = stats(ap["AP-20"].run.trades.filter(inP("oos"))), oos12 = stats(ap12Trades.filter(inP("oos")));
  const wfPositive = wfAP.filter((f) => f.ap11.net > 0).length;
  const wfBoPositive = wfBo.filter((f) => f.ap20.net > 0).length;
  const verdict = oos11.net > oos00.net && (oos11.profitFactor ?? 0) >= 1.2 && wfPositive >= 4 ? "PASSED (research)" : "FAILED";
  const boVerdict = oos20.net > oos12.net && (oos20.profitFactor ?? 0) >= 1.2 && wfBoPositive >= 4 ? "PASSED (research)" : "FAILED";
  const out = {
    generatedAt: new Date().toISOString(), slippagePerSide: SLIP, spread: SPREAD, sessions: days.length, sanity: results.sanity,
    representatives: Object.fromEntries(Object.entries(rep).map(([f, c]) => [f, c.id])),
    boRepresentatives: Object.fromEntries(Object.entries(boRep).map(([f, c]) => [f, c.id])),
    selection: { train: selTrain, validation: selVal, selected },
    boSelection: { train: selBoTrain, validation: selBoVal, selected: selectedBo },
    table,
    realQuotesReplay: { days: realAp.days, byVariant: realAp.byVariant },
    walkForward: { folds: wfAP, positive: wfPositive, v22Folds: wfBo, v22Positive: wfBoPositive },
    verdict: { rule: "OOS net > baseline, OOS PF >= 1.2, >= 4/6 positive folds", oosAP11: oos11, oosAP00: oos00, wfPositive, verdict, oosAP20: oos20, oosAP12: oos12, wfBoPositive, boVerdict },
  };
  const file = path.join(DIR, `ap-experiments-slip${SLIP}.json`);
  writeFileSync(file, JSON.stringify(out, null, 1));
  console.log("AP11", out.verdict.verdict, "sel", selected, "| AP20", out.verdict.boVerdict, "selBo", selectedBo, "->", file, "in", Math.round((Date.now() - t0) / 1000), "s");
  process.exit(0);
}

const OPTIONAL: Array<keyof MomentumV2Rules> = ["regime", "mtf", "breakout", "contractFilters", "trailing", "breakEven", "momentumFailureExit", "staleTimeStop"];
const SAFETY = Object.fromEntries(MANDATORY_RULES.map((r) => [r, true])) as Partial<MomentumV2Rules>;
const variants: Record<string, V2Run> = {};
const runs: Array<[string, Partial<MomentumV2Rules>]> = [
  ...(Object.keys(ALL_RULES_ON) as Array<keyof MomentumV2Rules>).map((r) => [`V1 + ${r}`, { [r]: true }] as [string, Partial<MomentumV2Rules>]),
  ["V2-safety", SAFETY],
  ...OPTIONAL.map((r) => [`V2-safety + ${r}`, { ...SAFETY, [r]: true }] as [string, Partial<MomentumV2Rules>]),
  ["V2-all", { ...ALL_RULES_ON }],
];
for (const [name, rules] of runs) { variants[name] = runV2(name, paper(rules, name.replace(/[^a-z0-9]+/gi, "-"))); process.stdout.write("."); }
console.log();

// adoption (train and validation, separately) - the out-of-sample period is never looked at here
const better = (x: Stats, base: Stats) => (x.net >= base.net && x.maxDrawdown <= 1.1 * base.maxDrawdown) || (x.net >= 0.9 * base.net && x.maxDrawdown <= 0.8 * base.maxDrawdown);
const adoptBy = (pick: (t: Trade) => boolean) => OPTIONAL.filter((r) => better(stats(variants[`V2-safety + ${r}`].trades.filter(pick)), stats(variants["V2-safety"].trades.filter(pick))));
const adoptedTrain = adoptBy((t) => t.period === "train");
const adoptedVal = adoptBy((t) => t.period === "validation");
const adopted = adoptedTrain.filter((r) => adoptedVal.includes(r));
variants["V2-adopted"] = runV2("V2-adopted", paper({ ...SAFETY, ...Object.fromEntries(adopted.map((r) => [r, true])) }, "adopted"));
results.adoption = { train: adoptedTrain, validation: adoptedVal, adopted };
console.log("adopted", results.adoption);

// walk-forward: decide the optional rules on everything before each quarter, trade the quarter
const folds = [["2025-07-01", "2025-09-30"], ["2025-10-01", "2025-12-31"], ["2026-01-01", "2026-03-31"], ["2026-04-01", "2026-06-30"], ["2026-07-01", "2026-09-30"], ["2026-10-01", "2026-12-08"]];
const ruleSetRuns = new Map<string, V2Run>();
const wf = folds.map(([a, b]) => {
  const rules = OPTIONAL.filter((r) => better(stats(variants[`V2-safety + ${r}`].trades.filter((t) => t.date < a)), stats(variants["V2-safety"].trades.filter((t) => t.date < a))));
  const key = rules.join(",") || "none";
  if (!ruleSetRuns.has(key)) ruleSetRuns.set(key, runV2(`WF[${key}]`, paper({ ...SAFETY, ...Object.fromEntries(rules.map((r) => [r, true])) }, `wf-${key}`)));
  const ts = ruleSetRuns.get(key)!.trades.filter((t) => t.date >= a && t.date <= b);
  const v1f = v1.filter((t) => t.date >= a && t.date <= b);
  return { fold: `${a}..${b}`, rules, v2: stats(ts), v1: stats(v1f) };
});
results.walkForward = { folds: wf, positive: wf.filter((f) => f.v2.net > 0).length, v1Positive: wf.filter((f) => f.v1.net > 0).length };

// comparison table + rejected profitable trades per rule (V1 trades a rule's variant did not take, valued at V1's own result)
const keyOf = (t: Trade) => `${t.date}|${t.sym}|${t.checkpoint}`;
const v1ByKey = new Map(v1.map((t) => [keyOf(t), t]));
const table: Record<string, unknown> = { V1: { ...summary(v1), signals: null, rejected: null } };
const ruleImpact: Record<string, unknown> = {};
for (const [name, run] of Object.entries(variants)) {
  const taken = new Set(run.trades.concat(run.research).map(keyOf));
  const blocked = v1.filter((t) => !taken.has(keyOf(t)));
  const reasonCounts: Record<string, number> = {};
  for (const r of run.rejections) reasonCounts[r.category] = (reasonCounts[r.category] ?? 0) + 1;
  table[name] = { ...summary(run.trades), signals: run.v1Signals, classifications: run.assessments, rejected: run.rejections.length, rejectedByReason: reasonCounts, researchTrades: run.research.length, research: stats(run.research), suspendedAtEnd: run.book.suspended };
  ruleImpact[name] = { v1TradesNotTaken: blocked.length, theirNet: Math.round(blocked.reduce((s, t) => s + t.net, 0)), profitableNotTaken: blocked.filter((t) => t.net > 0).length, profitableNotTakenNet: Math.round(blocked.filter((t) => t.net > 0).reduce((s, t) => s + t.net, 0)), losingNotTaken: blocked.filter((t) => t.net <= 0).length, losingNotTakenNet: Math.round(blocked.filter((t) => t.net <= 0).reduce((s, t) => s + t.net, 0)) };
}
results.table = table;
results.ruleImpact = ruleImpact;

// model V1 vs the production account's real momentum trades (same day / index / side)
const prodMomentum = (results.production as ReturnType<typeof reconcileProduction>).rows.filter((r) => r.source === "MIDDAY_MOMENTUM" && r.status === "CLOSED");
results.modelVsProduction = prodMomentum.map((r) => {
  const d = r.entryIst!.slice(0, 10), m = v1.filter((t) => t.date === d && t.sym === r.sym && t.side === r.side);
  return { date: d, time: r.entryIst!.slice(11), sym: r.sym, side: r.side, prodNet: r.net, modelTrades: m.map((t) => ({ entry: t.entryTime, exit: t.exitTime, net: t.net, rule: t.rule })), sameSign: m.length ? Math.sign(m[0].net) === Math.sign(r.net) : null };
});
const adoptedCfg = paper({ ...SAFETY, ...Object.fromEntries(adopted.map((r) => [r, true])) }, "adopted");
results.real = realReplay({ "V2-adopted": paper({ ...SAFETY, ...Object.fromEntries(adopted.map((r) => [r, true])) }, "adopted-real"), "V2-all": paper({ ...ALL_RULES_ON }, "all-real") });
results.trades = { V1: v1, "V2-adopted": variants["V2-adopted"].trades, "V2-all": variants["V2-all"].trades, "V2-safety": variants["V2-safety"].trades };
results.rejectionsSample = { "V2-all": variants["V2-all"].rejections.slice(-60), "V2-adopted": variants["V2-adopted"].rejections.slice(-60) };
const oosA = stats(variants["V2-adopted"].trades.filter((t) => t.period === "oos"));
const wfA = { folds: wf.length, positive: wf.filter((f) => f.v2.net > 0).length };
const evidence = { configHash: configHash(adoptedCfg), oos: { trades: oosA.trades, profitFactor: oosA.profitFactor, net: oosA.net, maxDrawdown: oosA.maxDrawdown }, walkForward: wfA, forwardPaper: null };
results.validation = { config: adoptedCfg.version, configHash: configHash(adoptedCfg), oos: oosA, walkForward: wfA, paperBlockers: modeBlockers(adoptedCfg, "PAPER", evidence, null), liveBlockers: modeBlockers(adoptedCfg, "LIVE", evidence, null) };
console.log("validation", results.validation);
writeFileSync(path.join(DIR, "results.json"), JSON.stringify(results, null, 1));
console.log("done in", Math.round((Date.now() - t0) / 1000), "s");
