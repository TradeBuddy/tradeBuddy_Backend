import type { Bar } from "../types/futures.types.js";

/**
 * Futures signal evaluation engine v2 (pure, deterministic). Given the parameters stored when a signal was issued and
 * the FUTURES CONTRACT's candles that came after it, it decides entry activation, every target, the stop, the exit and
 * the money - never looking at a candle before the signal or after the trade closed.
 *
 * Rules:
 * - Entry: a LIMIT_ZONE entry fills only when price trades inside [entryMin, entryMax] before the signal's validity ends.
 *   A bar that opens beyond the zone on the favourable side fills at its open (a better price), one that opens beyond
 *   the stop never fills (INVALIDATED - gapped through). Slippage from the execution model is applied once to fills.
 * - Targets are tracked one by one with timestamps. Target touches inside the entry bar are ignored (the order inside
 *   that bar is unknown); a stop touch in the entry bar counts only when it must have come after the fill.
 * - Stop and a not-yet-reached target inside the same later bar = AMBIGUOUS (the profitable one is never assumed first).
 * - A bar opening beyond the stop exits at that open (gap). Exits follow the exit policy stored with the signal.
 * - R is always measured on the INITIAL risk, even after the stop moves.
 */

export const SIGNAL_ENGINE_VERSION = "futures-signal-eval-v2";

export type ExitPolicy =
  | { kind: "FULL_T1" | "FULL_T2" | "FULL_T3"; version: string }
  | { kind: "PARTIAL"; weights: [number, number, number]; moveStopToEntryAfterT1: boolean; version: string }
  | { kind: "BREAKEVEN"; target: 1 | 2 | 3; version: string }
  | { kind: "TRAILING"; trailR: number; version: string }
  | { kind: "TIME"; version: string };

export interface ExecutionModel {
  slippageBps: number;
  version: string;
}

export type LifecycleStatus = "ISSUED" | "PENDING_ENTRY" | "ACTIVE" | "CLOSED" | "EVALUATED" | "EXPIRED_UNTRIGGERED" | "INVALIDATED" | "CANCELLED" | "NO_DATA" | "AMBIGUOUS";
export type FinalOutcome =
  | "PENDING_ENTRY" | "ACTIVE" | "T1_HIT" | "T2_HIT" | "T3_HIT" | "STOP_LOSS_HIT" | "TRAILING_STOP_HIT" | "TIMEOUT_PROFIT" | "TIMEOUT_LOSS"
  | "BREAKEVEN" | "EXPIRED_UNTRIGGERED" | "CONTRACT_EXPIRED" | "INVALIDATED" | "AMBIGUOUS" | "NO_DATA";
export type ReasonCode =
  | "HISTORICAL_CANDLES_MISSING" | "LIVE_FEED_UNAVAILABLE" | "BROKER_API_ERROR" | "STALE_MARKET_DATA" | "CONTRACT_DATA_UNAVAILABLE"
  | "INCOMPLETE_EVALUATION_WINDOW" | "INSUFFICIENT_GRANULARITY" | "INVALID_SIGNAL_PARAMETERS" | "MARKET_SESSION_CLOSED" | "EVALUATION_ERROR"
  | "GAPPED_THROUGH_STOP_BEFORE_ENTRY" | "SAME_BAR_STOP_AND_TARGET";

export interface SignalParams {
  side: "BUY" | "SELL";
  entryMin: number;
  entryMax: number;
  stop: number;
  targets: [number, number, number];
  issuedAt: number;
  /** Last moment the entry may activate. */
  validUntil: number;
  /** Evaluation deadline (holding period / session end), capped at contract expiry. */
  deadline: number;
  /** Contract expiry instant; a deadline at/after it ends as CONTRACT_EXPIRED. */
  expiryAt: number | null;
  lotSize: number;
  lots: number;
  exitPolicy: ExitPolicy;
  execution: ExecutionModel;
}

export interface Fill { leg: string; at: number; price: number; lots: number; reason: string }
export interface SignalEvent { type: string; at: number; price: number | null; detail?: Record<string, unknown> }

export interface Evaluation {
  lifecycle: LifecycleStatus;
  entryStatus: "PENDING" | "TRIGGERED" | "NOT_TRIGGERED" | "INVALID";
  finalOutcome: FinalOutcome;
  final: boolean;
  reasonCode: ReasonCode | null;
  entry: { at: number; price: number; requested: number; slippage: number } | null;
  targets: Array<{ level: number; hit: boolean; at: number | null }>;
  highestTarget: number;
  exits: Fill[];
  exit: { at: number; price: number; reason: string } | null;
  holdingMinutes: number | null;
  currentStop: number;
  risk: { perUnit: number; perLot: number; total: number } | null;
  rewardRisk: [number | null, number | null, number | null];
  grossPnl: number | null;
  grossR: number | null;
  excursion: { mfePoints: number; maePoints: number; mfePct: number; maePct: number; mfeR: number; maeR: number; mfeAt: number | null; maeAt: number | null; maxUnrealisedProfit: number; maxUnrealisedLoss: number } | null;
  barsUsed: number;
  events: SignalEvent[];
}

const round = (x: number, d = 4) => Math.round(x * 10 ** d) / 10 ** d;

/** Splits lots across T1..T3 by weight in whole lots; the remainder goes to the furthest leg with weight. */
export function allocateLots(lots: number, weights: [number, number, number]): [number, number, number] {
  const total = weights.reduce((s, w) => s + w, 0) || 1;
  const out = weights.map((w) => Math.floor((lots * w) / total)) as [number, number, number];
  let rest = lots - out.reduce((s, x) => s + x, 0);
  for (let k = 2; k >= 0 && rest > 0; k--) if (weights[k] > 0) { out[k] += rest; rest = 0; }
  return out;
}

/** Spec §4: stop and targets must sit on the correct sides of the entry, in order. */
export function validateParams(p: SignalParams): string | null {
  const [t1, t2, t3] = p.targets;
  if (!(p.entryMin > 0) || !(p.entryMax >= p.entryMin) || !(p.lotSize > 0) || !(p.lots >= 1)) return "entry, lot size or lots invalid";
  if (p.side === "BUY") {
    if (!(p.stop < p.entryMin)) return "BUY stop-loss must be below the entry";
    if (!(t1 > p.entryMax && t2 > t1 && t3 > t2)) return "BUY targets must be above the entry and ascending";
  } else {
    if (!(p.stop > p.entryMax)) return "SELL stop-loss must be above the entry";
    if (!(t1 < p.entryMin && t2 < t1 && t3 < t2)) return "SELL targets must be below the entry and descending";
  }
  if (!(p.validUntil >= p.issuedAt) || !(p.deadline > p.issuedAt)) return "validity or deadline before issue time";
  return null;
}

export function evaluateSignal(p: SignalParams, allBars: Bar[], now: number): Evaluation {
  const d = p.side === "BUY" ? 1 : -1;
  const events: SignalEvent[] = [{ type: "ISSUED", at: p.issuedAt, price: null }];
  const targets = p.targets.map((level) => ({ level, hit: false, at: null as number | null }));
  const base = { targets, highestTarget: 0, exits: [] as Fill[], exit: null, holdingMinutes: null, currentStop: p.stop, risk: null, rewardRisk: [null, null, null] as Evaluation["rewardRisk"], grossPnl: null, grossR: null, excursion: null, events };
  // Issued at or after its own deadline (e.g. an intraday signal published after the session closed): never actionable.
  if (p.deadline <= p.issuedAt) return { ...base, lifecycle: "INVALIDATED", entryStatus: "INVALID", finalOutcome: "INVALIDATED", final: true, reasonCode: "MARKET_SESSION_CLOSED", entry: null, barsUsed: 0, events: [...events, { type: "INVALIDATED", at: p.issuedAt, price: null, detail: { reason: "issued after its evaluation window had already closed (outside the trading session)" } }] };
  const invalid = validateParams(p);
  if (invalid) return { ...base, lifecycle: "INVALIDATED", entryStatus: "INVALID", finalOutcome: "INVALIDATED", final: true, reasonCode: "INVALID_SIGNAL_PARAMETERS", entry: null, barsUsed: 0, events: [...events, { type: "INVALIDATED", at: p.issuedAt, price: null, detail: { reason: invalid } }] };

  // Only candles that START after the signal was issued, up to the deadline (no look-ahead, nothing before issue).
  const end = Math.min(p.deadline, now);
  const bars = allBars.filter((b) => b.time > p.issuedAt && b.time < end).sort((a, b) => a.time - b.time);
  const slip = p.execution.slippageBps / 10_000;
  const windowDone = now >= p.deadline;

  // --- entry activation ---------------------------------------------------------------------------------------------
  let entryIdx = -1;
  let rawFill = 0;
  for (let i = 0; i < bars.length && bars[i].time < p.validUntil; i++) {
    const b = bars[i];
    const beyondStop = d === 1 ? b.open <= p.stop : b.open >= p.stop;
    if (beyondStop) return { ...base, lifecycle: "INVALIDATED", entryStatus: "NOT_TRIGGERED", finalOutcome: "INVALIDATED", final: true, reasonCode: "GAPPED_THROUGH_STOP_BEFORE_ENTRY", entry: null, barsUsed: i + 1, events: [...events, { type: "INVALIDATED", at: b.time, price: b.open, detail: { reason: "opened beyond the stop before the entry filled" } }] };
    const inZone = b.open >= p.entryMin && b.open <= p.entryMax;
    const better = d === 1 ? b.open < p.entryMin : b.open > p.entryMax;
    if (inZone || better) { entryIdx = i; rawFill = b.open; break; }
    if (b.low <= p.entryMax && b.high >= p.entryMin) { entryIdx = i; rawFill = d === 1 ? p.entryMax : p.entryMin; break; }
  }
  if (entryIdx < 0) {
    const validityOver = now >= p.validUntil;
    if (!validityOver) return { ...base, lifecycle: "PENDING_ENTRY", entryStatus: "PENDING", finalOutcome: "PENDING_ENTRY", final: false, reasonCode: null, entry: null, barsUsed: bars.length };
    const sawWindow = bars.some((b) => b.time < p.validUntil);
    if (!sawWindow) return { ...base, lifecycle: "NO_DATA", entryStatus: "PENDING", finalOutcome: "NO_DATA", final: windowDone, reasonCode: "HISTORICAL_CANDLES_MISSING", entry: null, barsUsed: 0, events: windowDone ? [...events, { type: "NO_DATA", at: p.validUntil, price: null }] : events };
    return { ...base, lifecycle: "EXPIRED_UNTRIGGERED", entryStatus: "NOT_TRIGGERED", finalOutcome: "EXPIRED_UNTRIGGERED", final: true, reasonCode: null, entry: null, barsUsed: bars.length, events: [...events, { type: "EXPIRED_UNTRIGGERED", at: p.validUntil, price: null }] };
  }

  const fill = rawFill * (1 + d * slip);
  const entryBar = bars[entryIdx];
  events.push({ type: "ENTRY_TRIGGERED", at: entryBar.time, price: round(fill, 2), detail: { requested: rawFill, slippage: round(fill - rawFill, 4) } });
  const riskPerUnit = Math.abs(fill - p.stop);
  if (!(riskPerUnit > 0)) return { ...base, lifecycle: "INVALIDATED", entryStatus: "INVALID", finalOutcome: "INVALIDATED", final: true, reasonCode: "INVALID_SIGNAL_PARAMETERS", entry: null, barsUsed: entryIdx + 1 };
  const risk = { perUnit: round(riskPerUnit), perLot: round(riskPerUnit * p.lotSize, 2), total: round(riskPerUnit * p.lotSize * p.lots, 2) };
  const rewardRisk = p.targets.map((t) => round((d * (t - fill)) / riskPerUnit, 2)) as Evaluation["rewardRisk"];

  // --- exit policy ---------------------------------------------------------------------------------------------------
  const pol = p.exitPolicy;
  const legLots: [number, number, number] =
    pol.kind === "PARTIAL" ? allocateLots(p.lots, pol.weights)
    : pol.kind === "FULL_T1" ? [p.lots, 0, 0] : pol.kind === "FULL_T2" ? [0, p.lots, 0] : pol.kind === "FULL_T3" ? [0, 0, p.lots]
    : pol.kind === "BREAKEVEN" ? (pol.target === 1 ? [p.lots, 0, 0] : pol.target === 2 ? [0, p.lots, 0] : [0, 0, p.lots])
    : pol.kind === "TRAILING" ? [0, 0, p.lots] // trail toward T3, the stop does the exiting
    : [0, 0, 0]; // TIME: no target exits
  let open = p.lots;
  let stop = p.stop;
  let stopMoved = false;
  const exits: Fill[] = [];
  let best = fill;
  let worst = fill;
  let mfeAt: number | null = null;
  let maeAt: number | null = null;
  let ambiguous = false;
  let last = entryBar;
  let used = entryIdx + 1;
  const exitAt = (at: number, price: number, lots: number, reason: string, leg: string) => {
    const px = price * (1 - d * slip);
    exits.push({ leg, at, price: round(px, 4), lots, reason });
    open -= lots;
    events.push({ type: reason === "TARGET" ? `EXIT_${leg}` : `EXIT_${reason}`, at, price: round(px, 2), detail: { lots } });
  };
  const track = (b: Bar) => {
    const fav = d === 1 ? b.high : b.low;
    const adv = d === 1 ? b.low : b.high;
    if (d * (fav - best) > 0) { best = fav; mfeAt = b.time; }
    if (d * (worst - adv) > 0) { worst = adv; maeAt = b.time; }
  };

  // The entry bar: its high/low may have come before the fill, so only adverse movement (which must follow the fill on
  // the way to the stop) counts; a stop touch here is after the fill.
  {
    const adv = d === 1 ? entryBar.low : entryBar.high;
    if (d * (worst - adv) > 0) { worst = adv; maeAt = entryBar.time; }
    const stopTouched = d === 1 ? entryBar.low <= stop : entryBar.high >= stop;
    if (stopTouched) exitAt(entryBar.time, stop, open, "STOP", "STOP");
  }
  for (let i = entryIdx + 1; i < bars.length && open > 0; i++) {
    const b = bars[i];
    used = i + 1;
    last = b;
    // Gap through the (current) stop at the open.
    if (d * (b.open - stop) <= 0) { track(b); exitAt(b.time, b.open, open, stopMoved ? "TRAILING_STOP" : "STOP", "STOP"); break; }
    const stopHit = d === 1 ? b.low <= stop : b.high >= stop;
    const newTargets = targets.map((t, k) => ({ k, t })).filter(({ t }) => !t.hit && (d === 1 ? b.high >= t.level : b.low <= t.level));
    if (stopHit && newTargets.length > 0) {
      // Order inside the bar is unknown - never assume the profitable touch came first.
      ambiguous = true;
      track(b);
      events.push({ type: "AMBIGUOUS", at: b.time, price: null, detail: { stop, targets: newTargets.map(({ k }) => k + 1) } });
      exitAt(b.time, stop, open, stopMoved ? "TRAILING_STOP" : "STOP", "STOP");
      break;
    }
    track(b);
    if (stopHit) { exitAt(b.time, stop, open, stopMoved ? "TRAILING_STOP" : "STOP", "STOP"); break; }
    for (const { k, t } of newTargets) {
      t.hit = true;
      t.at = b.time;
      events.push({ type: `T${k + 1}_HIT`, at: b.time, price: t.level });
      const lots = Math.min(open, legLots[k]);
      if (lots > 0) exitAt(b.time, t.level, lots, "TARGET", `T${k + 1}`);
      if (k === 0 && ((pol.kind === "PARTIAL" && pol.moveStopToEntryAfterT1) || pol.kind === "BREAKEVEN" || pol.kind === "TRAILING") && open > 0) {
        stop = fill;
        stopMoved = true;
        events.push({ type: "STOP_UPDATED", at: b.time, price: round(stop, 2), detail: { reason: "moved to entry after T1" } });
      }
    }
    if (pol.kind === "TRAILING" && targets[0].hit && open > 0) {
      const trail = best - d * pol.trailR * riskPerUnit;
      if (d * (trail - stop) > 0) { stop = trail; stopMoved = true; events.push({ type: "STOP_UPDATED", at: b.time, price: round(stop, 2), detail: { reason: `trailing ${pol.trailR}R` } }); }
    }
  }

  const highestTarget = targets.reduce((m, t, k) => (t.hit ? k + 1 : m), 0);
  const contractExpired = p.expiryAt !== null && p.deadline >= p.expiryAt;
  if (open > 0) {
    if (!windowDone) {
      // Still running: report progress, not a result.
      const excursion = excursionOf();
      return { lifecycle: "ACTIVE", entryStatus: "TRIGGERED", finalOutcome: "ACTIVE", final: false, reasonCode: null, entry: { at: entryBar.time, price: round(fill), requested: rawFill, slippage: round(fill - rawFill) }, targets, highestTarget, exits, exit: null, holdingMinutes: null, currentStop: round(stop), risk, rewardRisk, grossPnl: null, grossR: null, excursion, barsUsed: used, events };
    }
    exitAt(last.time, last.close, open, contractExpired ? "CONTRACT_EXPIRY" : "TIME", contractExpired ? "EXPIRY" : "TIME");
  }

  const qty = p.lotSize;
  const gross = exits.reduce((s, x) => s + d * (x.price - fill) * qty * x.lots, 0);
  const grossR = gross / risk.total;
  const finalExit = exits[exits.length - 1];
  const lastReason = finalExit.reason;
  const finalOutcome: FinalOutcome = ambiguous ? "AMBIGUOUS"
    : lastReason === "CONTRACT_EXPIRY" ? "CONTRACT_EXPIRED"
    : lastReason === "TRAILING_STOP" ? "TRAILING_STOP_HIT"
    : lastReason === "STOP" ? "STOP_LOSS_HIT"
    : lastReason === "TARGET" ? (`T${Math.max(highestTarget, 1)}_HIT` as FinalOutcome)
    : Math.abs(grossR) < 0.05 ? "BREAKEVEN" : grossR > 0 ? "TIMEOUT_PROFIT" : "TIMEOUT_LOSS";
  events.push({ type: "EVALUATED", at: finalExit.at, price: null, detail: { outcome: finalOutcome } });
  const excursion = excursionOf();
  return {
    lifecycle: ambiguous ? "AMBIGUOUS" : "EVALUATED", entryStatus: "TRIGGERED", finalOutcome, final: true, reasonCode: ambiguous ? "SAME_BAR_STOP_AND_TARGET" : null,
    entry: { at: entryBar.time, price: round(fill), requested: rawFill, slippage: round(fill - rawFill) },
    targets, highestTarget, exits, exit: { at: finalExit.at, price: finalExit.price, reason: lastReason },
    holdingMinutes: Math.round((finalExit.at - entryBar.time) / 60_000), currentStop: round(stop), risk, rewardRisk,
    grossPnl: round(gross, 2), grossR: round(grossR, 3), excursion, barsUsed: used, events,
  };

  function excursionOf(): Evaluation["excursion"] {
    const mfePoints = Math.max(0, d * (best - fill));
    const maePoints = Math.max(0, d * (fill - worst));
    return {
      mfePoints: round(mfePoints), maePoints: round(maePoints), mfePct: round((100 * mfePoints) / fill, 3), maePct: round((100 * maePoints) / fill, 3),
      mfeR: round(mfePoints / riskPerUnit, 3), maeR: round(maePoints / riskPerUnit, 3), mfeAt, maeAt,
      maxUnrealisedProfit: round(mfePoints * qtyAll(), 2), maxUnrealisedLoss: round(maePoints * qtyAll(), 2),
    };
  }
  function qtyAll() { return p.lotSize * p.lots; }
}
