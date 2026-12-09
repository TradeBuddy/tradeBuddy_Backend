/**
 * Momentum V2 entry engine (pure): regime, multi-timeframe trend / momentum, breakout confirmation and false-breakout
 * rejection on top of V1's midday-momentum signal, and a READY / WATCH / EMERGING / AVOID classification with every
 * check and reason. Confidence only ranks READY candidates - it is computed after the classification and never
 * changes it, so it cannot override a risk gate.
 */
import type { MomentumV2Config } from "./config.js";

export interface Bar { t: number; o: number; h: number; l: number; c: number }
export type Side = "CE" | "PE";
export type Regime = "BULLISH" | "BEARISH" | "SIDEWAYS" | "CHOPPY" | "ABNORMAL_VOLATILITY";
export type Classification = "READY" | "WATCH" | "EMERGING" | "AVOID";
export interface Check { rule: string; pass: boolean; detail: string }

/** What the risk layer says before any entry (risk.ts `entryRiskBlock`). */
export interface RiskGate { blocked: boolean; researchOnly: boolean; reasons: string[] }

export interface EntryInput {
  symbol: string;
  /** IST minutes of the decision. */
  minutes: number;
  dayOpen: number;
  price: number;
  /** Today's closed 5-minute bars from 09:15, in order. */
  session: Bar[];
  /** Closed 5-minute bars of earlier sessions (most recent last) - EMA / RSI warm-up only. */
  history: Bar[];
  /** Earlier daily bars (most recent last; today excluded). */
  daily: Bar[];
  /** Earlier India VIX daily closes (most recent last; today excluded). */
  vixCloses: number[];
  risk: RiskGate;
}

export interface EntryAssessment {
  version: string;
  symbol: string;
  checkpoint: number;
  classification: Classification;
  side: Side | null;
  regime: Regime;
  /** 0-100, for ranking READY candidates only. */
  confidence: number;
  /** Executable now (READY and not research-only). */
  executable: boolean;
  /** Why it is not READY (or, when READY, what confirmed it). */
  reasons: string[];
  checks: Check[];
  indexStop: number | null;
  move: number;
  /** V1's signal on its own, for comparison. */
  v1Signal: Side | null;
}

// ---- indicators ----------------------------------------------------------------------------------------------------

export function ema(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [];
  let e: number | null = null;
  for (const v of values) out.push((e = e === null ? v : e + k * (v - e)));
  return out;
}

export function rsi(values: number[], period: number): number | null {
  if (values.length <= period) return null;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  gain /= period; loss /= period;
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
  }
  return loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
}

/** Closed 15-minute bars built from 5-minute bars (IST quarter-hour buckets from 09:15). */
export function toFifteen(bars: Bar[]): Bar[] {
  const out: Bar[] = [];
  let cur: Bar | null = null, count = 0, bucket = -1;
  for (const b of bars) {
    const k = Math.floor((b.t + 19_800_000 - 15 * 60_000) / 900_000); // 09:15 IST aligned
    if (k !== bucket) {
      if (cur && count === 3) out.push(cur);
      cur = { ...b }; count = 1; bucket = k;
    } else if (cur) {
      cur.h = Math.max(cur.h, b.h); cur.l = Math.min(cur.l, b.l); cur.c = b.c; count += 1;
    }
  }
  if (cur && count === 3) out.push(cur);
  return out;
}

/** |close - open| / path length of the closes: 1 = straight line, near 0 = back and forth. */
export function efficiency(open: number, closes: number[]): number {
  let path = 0, prev = open;
  for (const c of closes) { path += Math.abs(c - prev); prev = c; }
  return path > 0 ? Math.abs(closes[closes.length - 1] - open) / path : 0;
}

/** Times today's closes crossed their running session average within the last `bars` bars. */
export function averageCrosses(closes: number[], bars: number): number {
  let sum = 0, crosses = 0, prevSign = 0;
  closes.forEach((c, i) => {
    sum += c;
    const sign = Math.sign(c - sum / (i + 1));
    if (i >= closes.length - bars && sign !== 0 && prevSign !== 0 && sign !== prevSign) crosses += 1;
    if (sign !== 0) prevSign = sign;
  });
  return crosses;
}

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
const pct = (v: number, digits = 2) => `${(v * 100).toFixed(digits)}%`;

// ---- V1 signal (same rule as autoPilot.middayMomentumSignal, from config) ------------------------------------------

export function checkpointAt(minutes: number, cfg: MomentumV2Config): number | null {
  const { checkpoints, entryDelay, entryWindow } = cfg.base;
  return checkpoints.find((cp) => minutes >= cp + entryDelay && minutes < cp + entryDelay + entryWindow) ?? null;
}

export function v1Signal(input: Pick<EntryInput, "dayOpen" | "price" | "session" | "minutes">, cfg: MomentumV2Config): { side: Side; stop: number; move: number } | null {
  const { dayOpen, price, minutes } = input;
  const closes = input.session.map((b) => b.c);
  if (!(dayOpen > 0) || !(price > 0)) return null;
  const expected = Math.floor((minutes - (9 * 60 + 15)) / 5);
  if (closes.length < Math.max(cfg.base.lookbackBars + 1, Math.floor(expected * 0.8))) return null;
  const move = price / dayOpen - 1;
  const recent = price / closes[closes.length - 1 - cfg.base.lookbackBars] - 1;
  const average = closes.reduce((s, c) => s + c, 0) / closes.length;
  const give = cfg.base.indexStopGiveback * Math.max(Math.abs(price - dayOpen), price * cfg.base.minStopPct);
  if (move >= cfg.base.minMove && recent > 0 && price > average) return { side: "CE", stop: Math.round((price - give) * 100) / 100, move };
  if (move <= -cfg.base.minMove && recent < 0 && price < average) return { side: "PE", stop: Math.round((price + give) * 100) / 100, move };
  return null;
}

// ---- regime --------------------------------------------------------------------------------------------------------

export function detectRegime(input: Pick<EntryInput, "dayOpen" | "price" | "session" | "daily" | "vixCloses">, cfg: MomentumV2Config): { regime: Regime; checks: Check[] } {
  const r = cfg.regime;
  const checks: Check[] = [];
  const vix = input.vixCloses;
  const vixPrev = vix.at(-1) ?? null;
  const vixAvg = vix.length >= 20 ? vix.slice(-20).reduce((s, v) => s + v, 0) / 20 : null;
  const vixJump = vix.length >= 2 ? vix[vix.length - 1] / vix[vix.length - 2] - 1 : null;
  const ranges = input.daily.slice(-20).map((b) => (b.h - b.l) / b.o);
  const medRange = median(ranges);
  const hi = Math.max(...input.session.map((b) => b.h), input.price), lo = Math.min(...input.session.map((b) => b.l), input.price);
  const rangeNow = (hi - lo) / input.dayOpen;
  const abnormal: string[] = [];
  if (vixPrev !== null && vixPrev > r.vixMax) abnormal.push(`India VIX ${vixPrev.toFixed(1)} > ${r.vixMax}`);
  if (vixPrev !== null && vixAvg !== null && vixPrev / vixAvg >= r.vixSpikeRatio) abnormal.push(`VIX ${vixPrev.toFixed(1)} is ${(vixPrev / vixAvg).toFixed(2)}x its 20-day average`);
  if (vixJump !== null && vixJump >= r.vixJump) abnormal.push(`VIX jumped ${pct(vixJump, 1)} yesterday`);
  if (medRange !== null && rangeNow / medRange >= r.rangeSpikeRatio) abnormal.push(`today's range ${pct(rangeNow)} is ${(rangeNow / medRange).toFixed(1)}x the 20-day median`);
  checks.push({ rule: "regime.volatility", pass: abnormal.length === 0, detail: abnormal.join("; ") || `VIX ${vixPrev?.toFixed(1) ?? "n/a"}, range ${pct(rangeNow)} (median ${medRange !== null ? pct(medRange) : "n/a"})` });
  const closes = input.session.map((b) => b.c);
  const er = closes.length ? efficiency(input.dayOpen, closes) : 0;
  const crosses = averageCrosses(closes, r.choppyCrossBars);
  const choppy = er < r.choppyEfficiencyMax || crosses >= r.choppyCrossesMin;
  checks.push({ rule: "regime.choppiness", pass: !choppy, detail: `efficiency ${er.toFixed(2)} (min ${r.choppyEfficiencyMax}), ${crosses} session-average crosses in the last ${r.choppyCrossBars} bars (max ${r.choppyCrossesMin - 1})` });
  const move = input.price / input.dayOpen - 1;
  const regime: Regime = abnormal.length ? "ABNORMAL_VOLATILITY" : choppy ? "CHOPPY" : Math.abs(move) < cfg.base.minMove ? "SIDEWAYS" : move > 0 ? "BULLISH" : "BEARISH";
  return { regime, checks };
}

// ---- multi-timeframe ---------------------------------------------------------------------------------------------

export function mtfChecks(input: Pick<EntryInput, "price" | "session" | "history" | "daily">, side: Side, cfg: MomentumV2Config): { checks: Check[]; dailyAligned: boolean | null; rsi5: number | null } {
  const m = cfg.mtf;
  const up = side === "CE";
  const all = [...input.history, ...input.session];
  const closes = all.map((b) => b.c);
  const fast = ema(closes, m.emaFast).at(-1) ?? null, slow = ema(closes, m.emaSlow).at(-1) ?? null;
  const r = rsi(closes.slice(-200), m.rsiPeriod);
  const f15 = toFifteen(all.slice(-400));
  const e15 = ema(f15.map((b) => b.c), m.ema15);
  const e15Now = e15.at(-1) ?? null, e15Prev = e15.at(-4) ?? null;
  const checks: Check[] = [];
  const emaOk = fast !== null && slow !== null && (up ? fast > slow : fast < slow);
  checks.push({ rule: "mtf.5m_ema", pass: emaOk, detail: `5m EMA${m.emaFast} ${fast?.toFixed(1)} ${up ? ">" : "<"} EMA${m.emaSlow} ${slow?.toFixed(1)} needed` });
  const rsiOk = r !== null && (up ? r >= m.rsiCallMin && r <= m.rsiCallMax : r >= m.rsiPutMin && r <= m.rsiPutMax);
  checks.push({ rule: "mtf.5m_rsi", pass: rsiOk, detail: `5m RSI${m.rsiPeriod} ${r?.toFixed(1) ?? "n/a"} (${up ? `${m.rsiCallMin}-${m.rsiCallMax}` : `${m.rsiPutMin}-${m.rsiPutMax}`})` });
  const t15Ok = e15Now !== null && e15Prev !== null && (up ? input.price > e15Now && e15Now >= e15Prev : input.price < e15Now && e15Now <= e15Prev);
  checks.push({ rule: "mtf.15m_trend", pass: t15Ok, detail: `15m EMA${m.ema15} ${e15Now?.toFixed(1) ?? "n/a"} (${e15Now !== null && e15Prev !== null ? (e15Now >= e15Prev ? "rising" : "falling") : "n/a"}), price ${input.price.toFixed(1)}` });
  const dEma = ema(input.daily.map((b) => b.c), m.dailyEma).at(-1) ?? null;
  const prevClose = input.daily.at(-1)?.c ?? null;
  const dailyAligned = dEma !== null && prevClose !== null ? (up ? prevClose >= dEma : prevClose <= dEma) : null;
  return { checks, dailyAligned, rsi5: r };
}

// ---- breakout -------------------------------------------------------------------------------------------------------

export type BreakoutState = "CONFIRMED" | "PENDING" | "INSIDE" | "EXTENDED" | "FAILED" | "WICK_REJECTED";

export function breakoutCheck(session: Bar[], price: number, side: Side, cfg: MomentumV2Config): { state: BreakoutState; level: number | null; detail: string } {
  const b = cfg.breakout;
  const before = session.slice(0, Math.max(0, session.length - b.recentBars));
  const recent = session.slice(-b.recentBars);
  if (before.length < 3) return { state: "INSIDE", level: null, detail: "too few bars for a breakout level" };
  const up = side === "CE";
  const level = up ? Math.max(...before.map((x) => x.h)) : Math.min(...before.map((x) => x.l));
  const beyond = (v: number) => (up ? v > level * (1 + b.bufferPct) : v < level * (1 - b.bufferPct));
  const ext = up ? price / level - 1 : 1 - price / level;
  const last = session[session.length - 1];
  const range = last.h - last.l;
  const wick = up ? last.h - Math.max(last.o, last.c) : Math.min(last.o, last.c) - last.l;
  const failed = recent.some((x) => (up ? x.h > level && x.c < level : x.l < level && x.c > level)) && !beyond(price);
  const confirms = session.slice(-b.confirmCloses).every((x) => beyond(x.c));
  const lv = level.toFixed(1);
  if (failed) return { state: "FAILED", level, detail: `false breakout: the last ${b.recentBars} bars poked ${up ? "above" : "below"} ${lv} and closed back` };
  if (!beyond(price)) return { state: "INSIDE", level, detail: `price ${price.toFixed(1)} has not broken today's earlier ${up ? "high" : "low"} ${lv}` };
  if (ext > b.maxExtensionPct) return { state: "EXTENDED", level, detail: `${pct(ext)} beyond the ${up ? "high" : "low"} ${lv} (max ${pct(b.maxExtensionPct)}) - chasing` };
  if (range > 0 && wick / range >= b.wickRejectRatio) return { state: "WICK_REJECTED", level, detail: `last bar rejected the move (wick ${Math.round((wick / range) * 100)}% of its range)` };
  if (!confirms) return { state: "PENDING", level, detail: `broke ${lv} but fewer than ${b.confirmCloses} closes beyond it` };
  return { state: "CONFIRMED", level, detail: `${b.confirmCloses} closes beyond ${lv}, ${pct(ext)} past it` };
}

// ---- the assessment -------------------------------------------------------------------------------------------------

export function assessEntry(input: EntryInput, cfg: MomentumV2Config): EntryAssessment | null {
  const checkpoint = checkpointAt(input.minutes, cfg);
  if (checkpoint === null) return null;
  const rules = cfg.rules;
  const base = v1Signal(input, cfg);
  const move = input.dayOpen > 0 ? input.price / input.dayOpen - 1 : 0;
  const { regime, checks: regimeChecks } = detectRegime(input, cfg);
  const checks: Check[] = [];
  const reasons: string[] = [];
  const result = (classification: Classification, side: Side | null, confidence = 0): EntryAssessment => ({
    version: cfg.version, symbol: input.symbol, checkpoint, classification, side, regime, confidence: Math.round(confidence),
    // Only PAPER / LIVE configs execute - checked here too, not only in the risk gate.
    executable: classification === "READY" && !input.risk.researchOnly && (cfg.mode === "PAPER" || cfg.mode === "LIVE"), reasons, checks, indexStop: base?.stop ?? null, move, v1Signal: base?.side ?? null,
  });

  if (rules.regime) checks.push(...regimeChecks);
  if (input.risk.blocked) {
    reasons.push(...input.risk.reasons);
    checks.push({ rule: "risk", pass: false, detail: input.risk.reasons.join("; ") });
    return result("AVOID", base?.side ?? null);
  }
  if (rules.regime && (regime === "ABNORMAL_VOLATILITY" || regime === "CHOPPY")) {
    reasons.push(`regime ${regime}: ${regimeChecks.filter((c) => !c.pass).map((c) => c.detail).join("; ")}`);
    return result("AVOID", base?.side ?? null);
  }
  if (!base) {
    // Not V1's signal: a move still building toward it is EMERGING, one fading or pulling back is WATCH, none is AVOID.
    const lean: Side | null = move >= cfg.base.minMove * 0.6 ? "CE" : move <= -cfg.base.minMove * 0.6 ? "PE" : null;
    if (!lean) {
      reasons.push(`no momentum: ${pct(move)} from the open (needs ${pct(cfg.base.minMove, 1)})`);
      return result("AVOID", null);
    }
    const closes = input.session.map((b) => b.c);
    const ref = closes[closes.length - 1 - cfg.base.lookbackBars];
    const recent = ref ? input.price / ref - 1 : 0;
    const average = closes.reduce((s, c) => s + c, 0) / Math.max(1, closes.length);
    const up = lean === "CE";
    const missing = [
      Math.abs(move) < cfg.base.minMove ? `move ${pct(move)} < ${pct(cfg.base.minMove, 1)}` : null,
      (up ? recent <= 0 : recent >= 0) ? `last 30 minutes ${pct(recent)} - not moving ${up ? "up" : "down"} any more` : null,
      (up ? input.price <= average : input.price >= average) ? `price on the wrong side of the session average ${average.toFixed(1)}` : null,
    ].filter((x): x is string => x !== null);
    const building = up ? recent > 0 : recent < 0;
    reasons.push(`${up ? "up" : "down"} move ${pct(move)} from the open, V1 signal incomplete: ${missing.join("; ") || "not enough bars yet"}`);
    return result(building ? "EMERGING" : "WATCH", lean);
  }
  const side = base.side;
  let classification: Classification = "READY";
  const downgrade = (to: Classification) => {
    const rank: Record<Classification, number> = { READY: 0, EMERGING: 1, WATCH: 2, AVOID: 3 };
    if (rank[to] > rank[classification]) classification = to;
  };
  if (rules.regime && regime !== (side === "CE" ? "BULLISH" : "BEARISH")) {
    reasons.push(`regime ${regime} does not support a ${side === "CE" ? "call" : "put"}`);
    downgrade("AVOID");
  }
  const mtf = mtfChecks(input, side, cfg);
  if (rules.mtf) {
    checks.push(...mtf.checks);
    const failed = mtf.checks.filter((c) => !c.pass);
    if (failed.length) { reasons.push(...failed.map((c) => `multi-timeframe: ${c.detail}`)); downgrade("WATCH"); }
  }
  const bo = breakoutCheck(input.session, input.price, side, cfg);
  if (rules.breakout) {
    checks.push({ rule: "breakout", pass: bo.state === "CONFIRMED", detail: bo.detail });
    if (bo.state === "FAILED") { reasons.push(bo.detail); downgrade("AVOID"); }
    else if (bo.state === "PENDING") { reasons.push(bo.detail); downgrade("EMERGING"); }
    else if (bo.state !== "CONFIRMED") { reasons.push(bo.detail); downgrade("WATCH"); }
  }
  if (classification === "READY") {
    reasons.push(`${side === "CE" ? "call" : "put"}: ${pct(move)} from the open${rules.regime ? `, regime ${regime}` : ""}${rules.mtf ? ", 5m and 15m trend agree" : ""}${rules.breakout ? `, ${bo.detail}` : ""}`);
    if (input.risk.researchOnly) reasons.push(...input.risk.reasons);
  }
  // Confidence: computed after the classification, used only to rank READY candidates.
  const er = efficiency(input.dayOpen, input.session.map((b) => b.c));
  const confidence = 100 * (0.25 * Math.min(1, Math.abs(move) / 0.008) + 0.2 * Math.min(1, er / 0.6) + 0.2 * (mtf.checks.filter((c) => c.pass).length / mtf.checks.length) + 0.15 * (mtf.dailyAligned ? 1 : 0) + 0.2 * (bo.state === "CONFIRMED" ? 1 : bo.state === "PENDING" ? 0.5 : 0));
  return result(classification, side, confidence);
}

/** At most one READY, executable candidate: the highest confidence among those the gates already passed. */
export function pickCandidate(assessments: EntryAssessment[]): EntryAssessment | null {
  return assessments.filter((a) => a.classification === "READY" && a.executable).sort((a, b) => b.confidence - a.confidence)[0] ?? null;
}
