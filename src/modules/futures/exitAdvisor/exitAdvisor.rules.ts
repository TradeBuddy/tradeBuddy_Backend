import { classifyOI, thresholdsForStep } from "../calculations/oiBuildup.js";
import { OIClassification } from "../types/futures.types.js";
import type { Profile } from "../strategies/types.js";

/**
 * Futures exit advisor (pure, server-side). Advice for ONE open position from the exit rules the research measured best.
 *
 * RULES (can say EXIT NOW / MOVE STOP):
 *   STOP          price at or through the active stop -> EXIT NOW. A stop is never widened.
 *   EXPIRY        expiry day -> EXIT NOW (or roll); Swing / Positional within 2 trading days of expiry -> EXIT or roll (CS-1).
 *   SESSION_END   Intraday at or after 15:15 IST -> EXIT NOW; an Intraday position carried overnight -> EXIT NOW.
 *   STYLE EXIT    the V4 matched-exit comparison (same 1,255 / 153 / 67 signals, all charges):
 *                   Intraday   ATR trailing stop (EXIT-04: best price -/+ 1.5 ATR)      PF 1.17 vs 1.07 for the T2 baseline
 *                   Swing      time exit after 7 hourly bars of market time (EXIT-06)    PF 1.01 vs 0.87
 *                   Positional take profit at T1 = entry +/- 1R (EXIT-02)                PF 1.44 vs 0.18 (37 trades - research)
 * WARNINGS (shown, never an exit on their own - not validated):
 *   RADAR_AGAINST the live radar now AVOIDs this side or favours the other side. In V4 a trend-invalidation exit (EXIT-07)
 *                 did WORSE than holding to the style exit, so this is information, not a rule.
 *   OI_AGAINST    the last 15 minutes' futures price + OI read against the position (window-level read; INV-01, untested).
 * DATA UNAVAILABLE when there is no fresh price - nothing is guessed.
 *
 * Research status: these exits were measured on 19 Nov - 1 Dec 2026 research data and are in forward test; none has been
 * independently validated. An exit only reduces exposure, so the advice is shown; it never opens or adds to a position.
 */

export const EXIT_RULES = Object.freeze({
  trailAtr: Object.freeze({ INTRADAY: 1.5, SWING: 2.5, POSITIONAL: 3.0 } as Record<Profile, number>),
  intradaySquareOffMinuteIst: 15 * 60 + 15,
  swingTimeExitMarketMinutes: 7 * 60,
  expiryExitTradingDays: 2,
  minStopImprovementAtr: 0.05,
  sessionOpenMinuteIst: 9 * 60 + 15,
  sessionCloseMinuteIst: 15 * 60 + 30,
});

export type ExitAction = "EXIT NOW" | "MOVE STOP" | "HOLD" | "DATA UNAVAILABLE";

export interface ExitPositionInput {
  instrument: string;
  contract?: string | null;
  source: "PAPER" | "BROKER" | "MANUAL";
  side: "LONG" | "SHORT";
  profile: Profile;
  entryPrice: number;
  quantity: number;
  /** The stop the position was opened with; null = none recorded (a stop is then suggested from ATR). */
  originalStop: number | null;
  /** The stop in force now (may already be trailed); defaults to originalStop. */
  currentStop?: number | null;
  target1?: number | null;
  /** ms; null when unknown (broker positions). */
  entryTime: number | null;
  /** Highest (long) / lowest (short) price since entry; null when unknown. */
  bestPrice: number | null;
  ltp: number | null;
  quoteFresh: boolean;
  /** Entry-timeframe ATR in futures prices. */
  atr: number | null;
  /** Trading days left to expiry (0 = expiry day); null when unknown. */
  tradingDaysToExpiry: number | null;
  radar?: { status: string; direction: string } | null;
  oiWindow?: { priceChangePct: number; oiChangePct: number } | null;
  /** Round-trip charges for exiting at a given price (all charges; injected so the rule module stays pure). */
  chargesAt?: (exitPrice: number) => number;
}

export interface ExitReason { code: string; kind: "RULE" | "WARNING" | "INFO"; message: string }

export interface ExitAdvice {
  instrument: string;
  contract: string | null;
  source: ExitPositionInput["source"];
  side: "LONG" | "SHORT";
  profile: Profile;
  action: ExitAction;
  /** The stop to have in place now (never wider than the current one). */
  stop: number | null;
  stopSuggested: boolean;
  target1: number | null;
  ltp: number | null;
  pnlNow: { gross: number; charges: number | null; net: number | null } | null;
  pnlAtStop: { net: number | null } | null;
  reasons: ExitReason[];
}

const istMinute = (t: number) => { const d = new Date(t + 19_800_000); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const istDay = (t: number) => Math.floor((t + 19_800_000) / 86_400_000);
const isWeekday = (t: number) => { const w = new Date(t + 19_800_000).getUTCDay(); return w >= 1 && w <= 5; };

/** Market minutes (09:15-15:30 IST, weekdays) between two instants. Exchange holidays are not known here - see note. */
export function marketMinutesBetween(from: number, to: number): number {
  if (to <= from) return 0;
  let total = 0;
  for (let day = istDay(from); day <= istDay(to); day++) {
    const dayStart = day * 86_400_000 - 19_800_000;
    if (!isWeekday(dayStart + 43_200_000)) continue;
    const open = dayStart + EXIT_RULES.sessionOpenMinuteIst * 60_000, close = dayStart + EXIT_RULES.sessionCloseMinuteIst * 60_000;
    const a = Math.max(open, from), b = Math.min(close, to);
    if (b > a) total += (b - a) / 60_000;
  }
  return Math.floor(total);
}

export function adviseExit(p: ExitPositionInput, now: number): ExitAdvice {
  const reasons: ExitReason[] = [];
  const add = (code: string, kind: ExitReason["kind"], message: string) => reasons.push({ code, kind, message });
  const d = p.side === "LONG" ? 1 : -1;
  const mult = EXIT_RULES.trailAtr[p.profile];

  // stops: the original (or a suggested one), never widened
  let stopSuggested = false;
  let original = p.originalStop;
  if (original === null && p.atr) {
    original = p.entryPrice - d * mult * p.atr;
    stopSuggested = true;
    add("NO_STOP_RECORDED", "INFO", `No stop recorded - suggested ${mult} ATR from entry (${original.toFixed(2)}). Place it with your broker.`);
  }
  let stop = p.currentStop ?? original;
  if (stop !== null && original !== null && d * (stop - original) < 0) stop = original; // never wider than the original
  const risk = original !== null ? Math.abs(p.entryPrice - original) : null;
  const target1 = p.target1 ?? (risk ? p.entryPrice + d * risk : null);

  const pnl = (price: number) => {
    const gross = d * (price - p.entryPrice) * p.quantity;
    const charges = p.chargesAt ? p.chargesAt(price) : null;
    return { gross: Math.round(gross), charges: charges === null ? null : Math.round(charges), net: charges === null ? null : Math.round(gross - charges) };
  };
  const base = { instrument: p.instrument, contract: p.contract ?? null, source: p.source, side: p.side, profile: p.profile, target1, ltp: p.ltp, stopSuggested };

  if (p.ltp === null || !p.quoteFresh) {
    add("NO_FRESH_PRICE", "RULE", "No fresh futures price - nothing is guessed. Keep your stop in place.");
    return { ...base, action: "DATA UNAVAILABLE", stop, pnlNow: null, pnlAtStop: stop === null ? null : { net: pnl(stop).net }, reasons };
  }
  const ltp = p.ltp;
  let action = "HOLD" as ExitAction;
  const exitNow = (code: string, message: string) => { action = "EXIT NOW"; add(code, "RULE", message); };

  // 1. stop
  if (stop !== null && d * (ltp - stop) <= 0) exitNow("STOP_HIT", `Price ${ltp.toFixed(2)} is at or through the stop ${stop.toFixed(2)}.`);
  // 2. expiry
  if (p.tradingDaysToExpiry !== null) {
    if (p.tradingDaysToExpiry <= 0) exitNow("EXPIRY_DAY", "Expiry day - exit (or roll to the next month) before the close.");
    else if (p.profile !== "INTRADAY" && p.tradingDaysToExpiry <= EXIT_RULES.expiryExitTradingDays)
      exitNow("EXPIRY_NEAR", `${p.tradingDaysToExpiry} trading day(s) to expiry - exit or roll (contract rule CS-1: liquidity thins near expiry).`);
  }
  // 3. Intraday session end / carried overnight
  if (p.profile === "INTRADAY") {
    if (p.entryTime !== null && istDay(p.entryTime) < istDay(now)) exitNow("INTRADAY_CARRIED", "An Intraday position was carried overnight - it is no longer an Intraday trade; exit.");
    else if (istMinute(now) >= EXIT_RULES.intradaySquareOffMinuteIst && isWeekday(now)) exitNow("SESSION_END", "15:15 IST or later - square off the Intraday position.");
  }
  // 4. style exits
  if (p.profile === "SWING") {
    if (p.entryTime === null) add("ENTRY_TIME_UNKNOWN", "INFO", "Entry time unknown - the Swing time exit (7 market hours) cannot be timed; check when you entered.");
    else {
      const held = marketMinutesBetween(p.entryTime, now);
      if (held >= EXIT_RULES.swingTimeExitMarketMinutes) exitNow("TIME_EXIT", `Held ${Math.floor(held / 60)}h${held % 60}m of market time - the Swing time exit (7 hours, EXIT-06) is due.`);
      else add("TIME_EXIT_PENDING", "INFO", `Swing time exit due after ${Math.ceil((EXIT_RULES.swingTimeExitMarketMinutes - held) / 60)} more market hour(s).`);
    }
  }
  if (p.profile === "POSITIONAL" && target1 !== null && d * (ltp - target1) >= 0) exitNow("T1_REACHED", `Target 1 (${target1.toFixed(2)}) reached - Positional takes profit at T1 (EXIT-02).`);
  if (p.profile === "INTRADAY" && p.atr && stop !== null && action !== "EXIT NOW") {
    const best = p.bestPrice !== null ? (d > 0 ? Math.max(p.bestPrice, ltp) : Math.min(p.bestPrice, ltp)) : ltp;
    if (p.bestPrice === null) add("PEAK_UNKNOWN", "INFO", "Peak price since entry unknown - the trail is measured from the current price.");
    const trail = best - d * mult * p.atr;
    if (d * (trail - stop) > EXIT_RULES.minStopImprovementAtr * p.atr) {
      if (d * (ltp - trail) <= 0) exitNow("TRAIL_HIT", `Price is through the trailing stop ${trail.toFixed(2)} (best ${best.toFixed(2)} - ${mult} ATR).`);
      else { action = "MOVE STOP"; stop = trail; add("TRAIL", "RULE", `Move the stop to ${trail.toFixed(2)} (best price ${best.toFixed(2)} - ${mult} ATR, EXIT-04). Never move it back.`); }
    }
  }

  // 5. warnings - information only
  if (p.radar) {
    const same = p.side === "LONG" ? "BUY" : "SELL", other = p.side === "LONG" ? "SELL" : "BUY";
    if ((p.radar.status === "AVOID" && p.radar.direction === same) || (p.radar.direction === other && ["READY", "WATCH", "EMERGING"].includes(p.radar.status)))
      add("RADAR_AGAINST", "WARNING", `The radar now reads ${p.radar.direction} / ${p.radar.status} against this position. Information only: exiting on such flips did worse than the style exit in testing.`);
  }
  if (p.oiWindow) {
    const c = classifyOI(p.oiWindow.priceChangePct, p.oiWindow.oiChangePct, thresholdsForStep(15));
    const against = p.side === "LONG" ? [OIClassification.SHORT_BUILDUP, OIClassification.LONG_UNWINDING] : [OIClassification.LONG_BUILDUP, OIClassification.SHORT_COVERING];
    if (against.includes(c)) add("OI_AGAINST", "WARNING", `Last 15 minutes: ${c.replace(/_/g, " ").toLowerCase()} (price ${p.oiWindow.priceChangePct.toFixed(2)}%, OI ${p.oiWindow.oiChangePct.toFixed(2)}%) - against the position. Untested signal (INV-01); keep the stop tight.`);
  }
  if (action === "HOLD") add("HOLD", "RULE", stop !== null ? `No exit rule triggered - keep the stop at ${stop.toFixed(2)}.` : "No exit rule triggered; no stop available - set one.");

  return { ...base, action, stop, pnlNow: pnl(ltp), pnlAtStop: stop === null ? null : { net: pnl(stop).net }, reasons };
}
