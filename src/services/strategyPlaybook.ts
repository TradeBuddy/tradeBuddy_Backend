import type { TraderType } from "@prisma/client";
import { env } from "../config/env.js";
import type { StrategyType } from "../models/strategy.model.js";
import { istDateKey } from "../utils/marketHours.js";
import { logger } from "../utils/logger.js";
import { featuresAt, loadCompletedDailyBars, regimeAt, type DailyBar } from "./backtest.service.js";
import { wouldTake } from "./backtestStrategies.js";
import { sessionFor } from "./exchangeCalendar.js";
import { getExpiries } from "./optionChain.service.js";
import { predict } from "./predictionEngine.service.js";
import { scopeOf, type StrategyScope } from "./strategyEvidence.service.js";

/**
 * OPTIONS_PLAYBOOK=ON (2026-12-15): the options setups that fit a trade type, from the real option-price backtest
 * (storage/options-research-v2, config B, 1 lot, after charges and estimated spread).
 *
 * How they were chosen: 618 strategy x scope x holding x expiry x trend combinations were screened on entries before
 * 2025-12-01 only, then checked on later entries in two price sources (1-minute and end-of-day). Only multi-trade rules
 * positive in all three and still positive at double the spread are here. Profit factors are [older, newer 1-minute,
 * newer end-of-day]; the last two cover the SAME months, so they are one out-of-sample period, not two.
 * Weaker entries: SHORT_SWING_STOCK_DOWN_PE (its falling-trend condition was settled after seeing the newer months) and
 * SHORT_SWING_INDEX_UP (3 days; the first screen passed its 2- and 5-day neighbours, not 3 days itself).
 *
 * A rule is active only on the conditions it was tested on: the trend AND the engine's own daily direction call on
 * completed bars, and the NEAREST expiry on or after the exit day being minDays-maxDays away (a farther expiry was
 * never tested). Whether a rule may be used with real money is decided by its live paper record: playbookPaper.ts.
 *
 * What it does: the fitting strategy is also tried, listed first and labelled. It never makes a setup READY, never
 * skips a live check and never hides anything else. Limits: forward paper trades are still missing, the tests used
 * fixed strikes (the live engine picks its own), and the newer months include a falling stock market.
 * No single CE buy, no positional (20+ days) setup and no futures setup met the bar.
 */
export type PlaybookTrend = "BULL" | "BEAR" | "SIDEWAYS";
export interface PlaybookRule {
  id: string;
  traderTypes: readonly TraderType[];
  scope: StrategyScope;
  strategy: StrategyType;
  trend: PlaybookTrend;
  /** Calendar days to expiry at entry, inclusive. */
  minDays: number;
  maxDays: number;
  /** Trading days held, the entry day being day 1 (the research's horizon). */
  holdDays: number;
  exit: string;
  trades: readonly [number, number, number];
  profitFactor: readonly [number, number, number];
}
/** A rule whose tested conditions hold today, with the expiry it must use and the expected move its strikes are placed by. */
export interface ActiveRule extends PlaybookRule { expiry: string; exitDay: string; sigmaPct: number }
export interface BestFitDto { id: string; traderTypes: readonly TraderType[]; label: string; exit: string; detail: string }

export const PLAYBOOK: readonly PlaybookRule[] = Object.freeze([
  { id: "INTRADAY_INDEX_SIDEWAYS", traderTypes: ["SCALPER", "INTRADAY_TRADER"], scope: "INDEX", strategy: "BULL_PUT_SPREAD", trend: "SIDEWAYS", minDays: 0, maxDays: 1, holdDays: 1, exit: "Exit the same day before the close", trades: [77, 60, 38], profitFactor: [1.95, 1.68, 2.98] },
  { id: "SHORT_SWING_INDEX_UP", traderTypes: ["OPTIONS_TRADER"], scope: "INDEX", strategy: "BULL_PUT_SPREAD", trend: "BULL", minDays: 8, maxDays: 14, holdDays: 3, exit: "Exit at the close of day 3 (entry day is day 1)", trades: [68, 44, 33], profitFactor: [1.92, 4.4, 3.54] },
  { id: "SWING_INDEX_UP", traderTypes: ["SWING_TRADER", "SHORT_TERM_INVESTOR"], scope: "INDEX", strategy: "BULL_PUT_SPREAD", trend: "BULL", minDays: 8, maxDays: 14, holdDays: 5, exit: "Exit at the close of day 5 (entry day is day 1)", trades: [73, 44, 35], profitFactor: [2.11, 1.72, 1.74] },
  { id: "SHORT_SWING_STOCK_DOWN", traderTypes: ["OPTIONS_TRADER"], scope: "STOCK", strategy: "BEAR_PUT_SPREAD", trend: "BEAR", minDays: 4, maxDays: 7, holdDays: 3, exit: "Exit at the close of day 3 (entry day is day 1)", trades: [110, 406, 500], profitFactor: [1.93, 2.44, 1.75] },
  { id: "SHORT_SWING_STOCK_DOWN_PE", traderTypes: ["OPTIONS_TRADER"], scope: "STOCK", strategy: "LONG_PUT", trend: "BEAR", minDays: 4, maxDays: 7, holdDays: 3, exit: "Exit at the close of day 3 (entry day is day 1)", trades: [115, 436, 501], profitFactor: [1.33, 2.04, 1.56] },
]);

export const playbookOn = (): boolean => env.optionsV2.playbook === "ON";

/** Rules for this market and viewer (no trader type = every type). Pure. */
export function playbookRules(input: { scope: StrategyScope; trend: PlaybookTrend | null; traderType: TraderType | null | undefined }): PlaybookRule[] {
  return PLAYBOOK.filter((r) => r.scope === input.scope && r.trend === input.trend && (!input.traderType || r.traderTypes.includes(input.traderType)));
}

const TYPE_LABEL: Partial<Record<TraderType, string>> = { SCALPER: "Scalper", INTRADAY_TRADER: "Intraday", OPTIONS_TRADER: "Options Trader", SWING_TRADER: "Swing", SHORT_TERM_INVESTOR: "Short-Term" };
const TREND_LABEL: Record<PlaybookTrend, string> = { BULL: "rising", BEAR: "falling", SIDEWAYS: "sideways" };

export function bestFitFor(rules: ActiveRule[], strategy: string, expiry: string): BestFitDto | null {
  const hits = rules.filter((r) => r.strategy === strategy && r.expiry === expiry);
  if (hits.length === 0) return null;
  const r = hits[0];
  const types = [...new Set(hits.flatMap((h) => h.traderTypes))];
  return {
    id: r.id,
    traderTypes: types,
    label: `Best fit: ${types.map((t) => TYPE_LABEL[t] ?? t).join(", ")} - ${TREND_LABEL[r.trend]} market`,
    exit: r.exit,
    detail: `${r.exit}. Past test after costs: profit factor ${r.profitFactor[0]} (older), ${Math.min(r.profitFactor[1], r.profitFactor[2])}-${Math.max(r.profitFactor[1], r.profitFactor[2])} (newer). Not yet proven on live paper trades.`,
  };
}

/** Drops labels meant for other trade types and lists the viewer's best fits first, otherwise keeping the order. Pure. */
export function applyBestFit<T extends { bestFit?: BestFitDto | null; rank: number }>(opps: T[], traderType: TraderType | null | undefined): T[] {
  if (!opps.some((o) => o.bestFit)) return opps;
  const own = opps.map((o) => (o.bestFit && traderType && !o.bestFit.traderTypes.includes(traderType) ? { ...o, bestFit: null } : o));
  return [...own.filter((o) => o.bestFit), ...own.filter((o) => !o.bestFit)].map((o, i) => ({ ...o, rank: i + 1 }));
}

/** The `n`-th trading day from `day` (itself day 1), on the exchange calendar; null when `day` is not a trading day. */
export function nthSession(day: string, n: number): string | null {
  if (!sessionFor(day)) return null;
  let current = day;
  for (let found = 1, guard = 0; found < n; ) {
    if (++guard > 40) return null;
    current = new Date(Date.parse(current) + 86_400_000).toISOString().slice(0, 10);
    if (sessionFor(current)) found++;
  }
  return current;
}

export interface DayRead { trend: PlaybookTrend | null; byHold: Map<number, { direction: "UP" | "DOWN" | "NEUTRAL"; regime: string; sigmaPct: number }> }

/** The rules whose tested conditions hold on `day`, each with its one tested expiry. Pure. */
export function activeRules(input: { scope: StrategyScope; read: DayRead; expiries: string[]; day: string; traderType: TraderType | null | undefined }): ActiveRule[] {
  const out: ActiveRule[] = [];
  for (const rule of playbookRules({ scope: input.scope, trend: input.read.trend, traderType: input.traderType })) {
    const d = input.read.byHold.get(rule.holdDays);
    if (!d || !wouldTake(rule.strategy, { direction: d.direction }, d.regime)) continue;
    const exitDay = nthSession(input.day, rule.holdDays);
    if (!exitDay) continue;
    const expiry = [...input.expiries].sort().find((e) => e >= exitDay);
    if (!expiry) continue;
    const days = Math.round((Date.parse(expiry) - Date.parse(input.day)) / 86_400_000);
    if (days >= rule.minDays && days <= rule.maxDays) out.push({ ...rule, expiry, exitDay, sigmaPct: d.sigmaPct });
  }
  return out;
}

const HOLDS = [...new Set(PLAYBOOK.map((r) => r.holdDays))];
/** Trend and per-holding direction call from completed daily bars only. Pure. */
export function readFrom(bars: DailyBar[]): DayRead | null {
  if (bars.length < 61) return null;
  const regime = regimeAt(bars);
  const trend = regime.split("_")[0];
  const byHold: DayRead["byHold"] = new Map();
  for (const h of HOLDS) {
    const p = predict(featuresAt(bars, h));
    if (p.expectedRange) byHold.set(h, { direction: p.direction as "UP" | "DOWN" | "NEUTRAL", regime, sigmaPct: (p.expectedRange.upperBound - p.expectedRange.lowerBound) / 2 / bars[bars.length - 1].close });
  }
  return { trend: trend === "BULL" || trend === "BEAR" || trend === "SIDEWAYS" ? trend : null, byHold };
}

const readCache = new Map<string, { day: string; read: Promise<DayRead | null> }>();
/** The backtest's own trend (30-session change beyond +/-4%) and direction call on completed daily bars, once per day. */
export function dayRead(symbol: string, now: number): Promise<DayRead | null> {
  const day = istDateKey(new Date(now));
  const hit = readCache.get(symbol);
  if (hit?.day === day) return hit.read;
  const read = (async (): Promise<DayRead | null> => {
    const { bars } = await loadCompletedDailyBars(symbol, new Date(Date.UTC(2019, 0, 1)), new Date(now));
    return readFrom(bars);
  })().catch((err) => {
    logger.debug({ err, symbol }, "Playbook read unavailable");
    readCache.delete(symbol);
    return null;
  });
  readCache.set(symbol, { day, read });
  return read;
}

export async function playbookFor(symbol: string, traderType: TraderType | null | undefined, now: number): Promise<ActiveRule[]> {
  if (!playbookOn()) return [];
  const read = await dayRead(symbol, now);
  if (!read?.trend) return [];
  return activeRules({ scope: scopeOf(symbol), read, expiries: await getExpiries(symbol).catch(() => []), day: istDateKey(new Date(now)), traderType });
}
