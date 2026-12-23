import { experimentValidation, usageAllowed, validationGateMode, validationHold, validationLabel } from "./validationGate.js";
import { loadLifecycles, strategyKeyOf } from "./strategySuspension.service.js";
import { prisma } from "../config/database.js";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { isIndianMarketOpen, istDateKey } from "../utils/marketHours.js";
import { getCurrentTick, isTickStale } from "./market.service.js";
import { TODAY_QUOTE_MAX_AGE_MS } from "./todayGate.js";
import { todayFutures, todayReadySignals, type TodaySignalDto } from "./todaySignals.js";
import { filteredRows } from "../modules/futures/services/futuresSignal.service.js";
import { radarSnapshot } from "../modules/futures/services/futuresRadar.service.js";
import { getQuoteByKey } from "../modules/futures/services/futuresMarketData.service.js";
import { isTradingDay } from "./exchangeCalendar.js";
import { keyForUnderlyingSymbol } from "./instrumentRegistry.js";
import * as connectionRepository from "../repositories/connection.repository.js";
import * as upstoxClient from "../integrations/upstox/upstox.client.js";
import { mapQuoteToTick } from "../integrations/upstox/upstox.mapper.js";
import { GAP_FADE_EXIT_AT, INDICATOR_COOLDOWN_MS, MOMENTUM_KEEP_ARM, gapFadeExit, indicatorExit, istMinutes, middayMomentumExit, momentumCheckpoint } from "./autoPilot.service.js";
import { AUTO_SIGNAL_EVIDENCE, MAX_CHASE, MONEY_GUIDE, RADAR_MOMENTUM_CHECKPOINTS, autoSignalsNow, decorateBuy, rankSignals, roundTripCharges, type AutoSignal, type Experiment, type HiddenSignal } from "./autoSignals.service.js";
import { entryState, signalQualityConfig } from "./signalQuality.js";
import { getLatestPrediction } from "./predictionCache.js";
import { deliverExternally, type ChannelAlert } from "./alertChannels.service.js";
import { channelDeps } from "./tradeAlert.service.js";
import { hasLiveAccess } from "./liveAccess.service.js";
import { alertPrefsFor, type AlertPrefs } from "./lockedTradeRules.js";

/**
 * The Options Radar's own signal log: every "What to buy now" signal the Radar shows is recorded once, at the price a
 * user would pay then (the ask), and followed minute by minute with real option prices and the signal's own exits
 * (book +50%, gain lock, index / option stop, 15:15) - 1 lot after charges. It tells users when to EXIT, guards the
 * one-losing-call rule, and is the live track record per signal and side. Independent of users and the auto-pilot.
 */

export interface RadarSignalRow {
  id: string;
  signalKey: string;
  tradeDate: string;
  symbol: string;
  experiment: string;
  optionType: string;
  instrumentKey: string;
  contractLabel: string;
  lotSize: number;
  shownAt: Date;
  entryPremium: number;
  indexStop: number | null;
  targetPremium: number | null;
  stopPremium: number | null;
  verdict: string | null;
  rewardRisk: number | null;
  status: string;
  lastPremium: number | null;
  lastPremiumAt: Date | null;
  peakPremium: number | null;
  exitPremium: number | null;
  exitAt: Date | null;
  exitReason: string | null;
  netPnl: number | null;
  hidden?: boolean;
  hiddenReason?: string | null;
}

/** The Radar follows open signals every 30 seconds (exit messages at most about half a minute behind the price). */
const PASS_MS = 30_000;
const QUOTE_FRESH_MS = 60_000;
/** The panel's data is the same for every viewer: built at most every 15 seconds, shared. */
const VIEW_TTL_MS = 15_000;
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const r2 = (x: number) => Math.round(x * 100) / 100;
const isBuy = (s: AutoSignal) => s.action === "BUY_CALL" || s.action === "BUY_PUT";

/** The slot a signal fills: one momentum signal per checkpoint, one gap fade per day, indicator per entry minute. Pure. */
export function signalKeyFor(s: Pick<AutoSignal, "symbol" | "experiment">, tradeDate: string, minutes: number): string | null {
  if (s.experiment === "MIDDAY_MOMENTUM") {
    const cp = momentumCheckpoint(minutes, RADAR_MOMENTUM_CHECKPOINTS);
    return cp === null ? null : `${tradeDate}|${s.symbol}|MIDDAY_MOMENTUM|${hhmm(cp)}`;
  }
  if (s.experiment === "GAP_FADE") return `${tradeDate}|${s.symbol}|GAP_FADE`;
  return `${tradeDate}|${s.symbol}|INDICATOR|${hhmm(minutes)}`;
}

/** Whether a live BUY signal starts a new logged signal: none open for that index and signal, and (indicator) 15 minutes after the last exit. Pure. */
export function shouldRecord(s: Pick<AutoSignal, "symbol" | "experiment">, today: Array<Pick<RadarSignalRow, "symbol" | "experiment" | "status" | "exitAt">>, now: number): boolean {
  const same = today.filter((row) => row.symbol === s.symbol && row.experiment === s.experiment);
  if (same.some((row) => row.status === "OPEN")) return false;
  if (s.experiment === "INDICATOR") {
    const lastExit = Math.max(0, ...same.map((row) => row.exitAt?.getTime() ?? 0));
    if (lastExit && now - lastExit < INDICATOR_COOLDOWN_MS) return false;
  }
  return true;
}

/** Plain-language exit reason from the signal's own exit rule. Pure. */
export function plainExitReason(rule: string): string {
  if (/book profit/i.test(rule)) return "Target hit (+50%)";
  if (/protect profit/i.test(rule)) return "Profit protected (it fell back from its best)";
  if (/lock the gain/i.test(rule)) return "Trailing exit (fell 25% from its best)";
  if (/time exit/i.test(rule)) return "15:15 exit";
  if (/stop/i.test(rule)) return "Stop hit";
  return rule;
}

/** One minute of an open signal: new peak and, when its own rule says so, the exit. Pure. */
export function settleStep(row: Pick<RadarSignalRow, "experiment" | "optionType" | "entryPremium" | "indexStop" | "peakPremium">, price: number | null, underlying: number | null, now: number):
  { peakPremium: number | null; exit: { reason: string } | null } {
  const minutes = istMinutes(now);
  const gain = price !== null && row.entryPremium > 0 ? price / row.entryPremium - 1 : null;
  const peakPremium = price === null ? row.peakPremium : Math.max(row.peakPremium ?? row.entryPremium, price);
  const peakGain = peakPremium !== null ? peakPremium / row.entryPremium - 1 : null;
  const entry = { optionType: row.optionType as "CE" | "PE", stop: row.indexStop ?? Number.NaN };
  // A shadow row (SHADOW_<STRATEGY>, V2.3 AP-08) follows its strategy's own exit rule.
  const experiment = row.experiment.startsWith("SHADOW_") ? row.experiment.slice("SHADOW_".length) : row.experiment;
  const rule = experiment === "INDICATOR" ? indicatorExit(gain, minutes)
    : experiment === "MIDDAY_MOMENTUM" ? middayMomentumExit(entry, underlying, minutes, gain, peakGain)
      : gapFadeExit(entry, underlying, minutes);
  return { peakPremium, exit: rule ? { reason: plainExitReason(rule) } : null };
}

/** An indicator signal can be bought for this long after it is first shown (it can flicker off the next minute). */
export const INDICATOR_BUY_WINDOW_MS = 5 * 60_000;

/** Until when a logged signal may still be bought: momentum to the end of its checkpoint window, gap fade to 09:45, indicator 5 minutes. Pure. */
export function buyUntilFor(row: Pick<RadarSignalRow, "experiment" | "signalKey" | "tradeDate" | "shownAt">): Date {
  const at = (hm: string) => new Date(Date.parse(`${row.tradeDate}T${hm}:00+05:30`));
  if (row.experiment === "MIDDAY_MOMENTUM") {
    const [h, m] = row.signalKey.split("|")[3].split(":").map(Number);
    return at(hhmm(h * 60 + m + 20));
  }
  if (row.experiment === "GAP_FADE") return at("09:45");
  return new Date(row.shownAt.getTime() + INDICATOR_BUY_WINDOW_MS);
}

/** Losing signals in a row, newest first (closed signals only). Pure. */
export function losingStreak(closed: Array<Pick<RadarSignalRow, "netPnl" | "exitAt">>): number {
  let n = 0;
  for (const row of [...closed].filter((r) => r.netPnl !== null).sort((a, b) => (b.exitAt?.getTime() ?? 0) - (a.exitAt?.getTime() ?? 0))) {
    if ((row.netPnl as number) < 0) n += 1;
    else break;
  }
  return n;
}

/** The next trading day after `date` (YYYY-MM-DD) as words: "tomorrow" or e.g. "Mon 7 Dec". Holidays and weekends skipped. */
export function nextTradingDayWords(date: string, tradingDay: (d: string) => boolean = isTradingDay): string {
  let d = new Date(`${date}T00:00:00Z`);
  for (let i = 1; i <= 15; i++) {
    d = new Date(d.getTime() + 86_400_000);
    const key = d.toISOString().slice(0, 10);
    if (tradingDay(key)) return i === 1 ? "tomorrow" : d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).replace(",", "");
  }
  return "the next trading day";
}

/** What the Radar is doing next, as data the panel words in any language. Pure. */
export type NextCheck =
  | { kind: "CLOSED_TODAY"; day: string }
  | { kind: "BEFORE_OPEN" }
  | { kind: "GAP_NOW" }
  | { kind: "WATCHING"; trendAt: string | null }
  | { kind: "NEXT_DAY"; day: string };
export function nextCheckInfo(minutes: number, date?: string, tradingDay: (d: string) => boolean = isTradingDay): NextCheck {
  if (date && !tradingDay(date)) return { kind: "CLOSED_TODAY", day: nextTradingDayWords(date, tradingDay) };
  if (minutes < 9 * 60 + 30) return { kind: "BEFORE_OPEN" };
  if (minutes < 9 * 60 + 45) return { kind: "GAP_NOW" };
  if (minutes <= 14 * 60 + 30) {
    const cp = RADAR_MOMENTUM_CHECKPOINTS.map((c) => c + 5).find((c) => c > minutes);
    return { kind: "WATCHING", trendAt: cp !== undefined && cp <= 14 * 60 + 30 ? hhmm(cp) : null };
  }
  return { kind: "NEXT_DAY", day: date ? nextTradingDayWords(date, tradingDay) : "tomorrow" };
}

/** The same in English - leads with what is running now (the indicator watches every minute 09:45-14:30). Pure. */
export function nextChance(minutes: number, date?: string, tradingDay: (d: string) => boolean = isTradingDay): string {
  const n = nextCheckInfo(minutes, date, tradingDay);
  if (n.kind === "CLOSED_TODAY") return `Next check: ${n.day} 09:30 - the market is closed today`;
  if (n.kind === "BEFORE_OPEN") return "Next check: 09:30 (opening gap); then the indicator watches every minute until 14:30";
  if (n.kind === "GAP_NOW") return "Opening-gap check now, until 09:45; the indicator watches every minute from 09:45";
  if (n.kind === "WATCHING") return `Watching every minute until 14:30 (indicator)${n.trendAt ? `; next trend check at ${n.trendAt}` : ""}`;
  return `Next check: ${n.day} 09:30`;
}

const rs = (v: number) => `Rs ${Math.round(Math.abs(v)).toLocaleString("en-IN")}`;
const rp = (v: number) => `Rs ${v.toFixed(2)}`;
type AlertRow = Pick<RadarSignalRow, "id" | "symbol" | "optionType" | "contractLabel" | "lotSize" | "shownAt" | "entryPremium" | "targetPremium" | "stopPremium" | "indexStop" | "verdict"> & Partial<Pick<RadarSignalRow, "exitPremium" | "exitAt" | "exitReason" | "netPnl" | "experiment" | "signalKey" | "tradeDate">>;

/** The BUY message for the external channels, in plain words. Pure. */
export function buyAlert(row: AlertRow): ChannelAlert {
  const side = row.optionType === "CE" ? `Call - gains if ${row.symbol} rises` : `Put - gains if ${row.symbol} falls`;
  const stop = row.stopPremium !== null ? `about ${rp(row.stopPremium)}` : `when ${row.symbol} reaches ${row.indexStop}`;
  const max = rp(row.entryPremium * (1 + MAX_CHASE));
  const by = row.signalKey && row.experiment && row.tradeDate ? hhmm(istMinutes(buyUntilFor({ experiment: row.experiment, signalKey: row.signalKey, tradeDate: row.tradeDate, shownAt: row.shownAt }).getTime())) : null;
  return {
    id: `radar-buy-${row.id}`, severity: "HIGH", title: `BUY ${row.contractLabel}`, link: "/radar", createdAt: row.shownAt.toISOString(), dataTimestamp: row.shownAt.toISOString(), recommendation: null,
    message: `${side}. Buy at about ${rp(row.entryPremium)} (pay at most ${rp(row.entryPremium * (1 + MAX_CHASE))}), 1 lot = ${row.lotSize}. Sell${row.targetPremium !== null ? ` at ${rp(row.targetPremium)} for profit or` : ""} at ${stop} if it goes wrong; sell by 15:15 at the latest. Today: ${row.verdict === "STRONG" ? "GOOD" : "FAIR"}.`,
    suggestedAction: `Buy 1 lot with a LIMIT order at ${max} or less (not a market order)${by ? `, by ${by} only - if it hasn't filled by then, skip it` : ""}. Place the stop-loss straight away. Same-day trade - you can lose a large part of what you pay.`,
  };
}

/** The SELL message when the signal exits by its own rule. Pure. */
export function sellAlert(row: AlertRow): ChannelAlert {
  const at = row.exitAt ?? new Date();
  return {
    id: `radar-sell-${row.id}`, severity: "HIGH", title: `SELL ${row.contractLabel} now`, link: "/radar", createdAt: at.toISOString(), dataTimestamp: at.toISOString(), recommendation: null,
    message: `${row.exitReason ?? "Exit"} - price about ${row.exitPremium != null ? rp(row.exitPremium) : "-"}. Bought at ${rp(row.entryPremium)}: ${row.netPnl != null ? `${row.netPnl >= 0 ? "+" : "-"}${rs(row.netPnl)} for 1 lot after charges` : ""}.`,
    suggestedAction: "If you bought it, sell it on your broker now.",
  };
}

/** Sends BUY / SELL messages to every user who opted in (radarSignalAlerts), has a Telegram or webhook channel and their own live (Upstox) access. Never throws. */
/** The most one Options trade may lose for this user: min(capital x max risk %, the cap for their risk level), as on the Radar. Pure. */
export function optionsTradeLimit(user: { accountCapital: number | null; maxRiskPerTradePercent: number | null; riskLevel: string }): number {
  const caps: Record<string, number> = { CONSERVATIVE: env.risk.maxLossPerTradeConservative, MODERATE: env.risk.maxLossPerTradeModerate, AGGRESSIVE: env.risk.maxLossPerTradeAggressive };
  const cap = caps[user.riskLevel] ?? env.risk.maxLossPerTradeModerate;
  const pct = user.maxRiskPerTradePercent && user.maxRiskPerTradePercent > 0 ? user.maxRiskPerTradePercent : 1;
  return user.accountCapital && user.accountCapital > 0 ? Math.min(cap, (user.accountCapital * pct) / 100) : cap;
}

/** Rs lost on 1 lot of a logged signal if its stop-loss is hit, after charges (as the Radar card shows), or null without an option stop. Pure. */
export function signalLossAtStop(row: Pick<RadarSignalRow, "entryPremium" | "stopPremium" | "lotSize">): number | null {
  return row.stopPremium !== null ? -signalNet(row.entryPremium, row.stopPremium, row.lotSize) : null;
}

/**
 * Sends the BUY / SELL messages to every opted-in user with live access - except a signal that can lose more than the
 * user's own limit per trade (the Radar shows it as "too big for you - skip"): neither its BUY nor its SELL goes to them.
 */
export async function notifyOptedIn(alerts: ChannelAlert[], lossById: Map<string, number | null> = new Map()): Promise<number> {
  if (!alerts.length) return 0;
  try {
    const users = await prisma.user.findMany({ where: { tradeAlertPrefs: { path: ["radarSignalAlerts"], equals: true } }, select: { id: true, riskLevel: true, tradeAlertPrefs: true, accountCapital: true, maxRiskPerTradePercent: true } });
    let sent = 0;
    for (const user of users) {
      // Live prices only to users with their own usable Upstox connection (the same rule as the Radar page and API).
      if (!(await hasLiveAccess(user.id))) continue;
      const limit = optionsTradeLimit(user);
      const mine = alerts.filter((a) => { const loss = lossById.get(a.id); return loss === undefined || loss === null || loss <= limit; });
      if (!mine.length) continue;
      const prefs = alertPrefsFor(user.riskLevel, (user.tradeAlertPrefs ?? {}) as Partial<AlertPrefs>);
      const results = await deliverExternally(mine, { ...prefs.channels, externalMinSeverity: "INFO" }, channelDeps());
      sent += results.filter((r) => r.status === "SENT").length;
    }
    return sent;
  } catch (err) {
    logger.warn({ err }, "Radar signals: alert delivery failed");
    return 0;
  }
}

/** Net rupees for 1 lot after spread already in the prices and all charges. Pure. */
export function signalNet(entry: number, exit: number, lotSize: number): number {
  return Math.round((exit - entry) * lotSize - roundTripCharges(entry, exit, lotSize));
}

/** Sell-side prices for the open signals: the live feed when fresh, else one broker quote call. */
async function exitPrices(keys: string[], now: number): Promise<Map<string, { price: number; at: number }>> {
  const out = new Map<string, { price: number; at: number }>();
  const missing: string[] = [];
  for (const key of keys) {
    const tick = getCurrentTick(key);
    const at = tick?.capturedAt instanceof Date ? tick.capturedAt.getTime() : 0;
    const price = tick?.bid && tick.bid > 0 ? tick.bid : tick?.ltp;
    if (price && price > 0 && now - at < QUOTE_FRESH_MS) out.set(key, { price, at });
    else missing.push(key);
  }
  if (!missing.length) return out;
  try {
    const connection = await connectionRepository.findAnyConnected();
    if (!connection?.accessToken) return out;
    const response = await upstoxClient.getFullQuote(missing, connection.accessToken);
    for (const raw of Object.values(response.data ?? {})) {
      const tick = mapQuoteToTick(raw.instrument_token, raw);
      const price = tick.bid && tick.bid > 0 ? tick.bid : tick.ltp;
      if (price && price > 0) out.set(raw.instrument_token, { price, at: now });
    }
  } catch (err) {
    logger.warn({ err }, "Radar signals: option quotes unavailable");
  }
  return out;
}

let cache: { at: number; data: Awaited<ReturnType<typeof autoSignalsNow>> } | null = null;

/** The log row for a live signal (shown or hidden): the price a user would pay then, and its bid / ask. Pure. */
export function signalRowData(s: AutoSignal | HiddenSignal, key: string, tradeDate: string, now: number) {
  const c = s.contract!;
  return {
    signalKey: key, tradeDate, symbol: s.symbol, experiment: s.experiment, optionType: c.optionType, instrumentKey: c.instrumentKey, contractLabel: c.tradingName, strike: c.strike, expiry: c.expiry,
    lotSize: c.lotSize, shownAt: new Date(now), entryPremium: c.premium, indexAtEntry: s.spot, indexStop: s.indexStop, targetPremium: c.targetPremium, stopPremium: c.stopPremium ?? s.today?.stopOptionPrice ?? null,
    verdict: s.today?.verdict ?? null, rewardRisk: s.today?.rewardRisk ?? null, lastPremium: c.premium, lastPremiumAt: new Date(now), peakPremium: c.premium,
    bidAtEntry: c.bid ?? null, askAtEntry: c.ask ?? null,
    ...predictionColumns(s.symbol, now),
  };
}

/** A3 made testable: the prediction engine's reading when the signal was logged - "NONE" when there was no reading within
 *  the configured age (what the A3 rule itself sees). Read-only use of the engine's cache; the engine is unchanged. */
export function predictionColumns(symbol: string, now: number) {
  const p = getLatestPrediction(symbol, signalQualityConfig().indicatorPredictionMaxAgeSec * 1000, now);
  return p
    ? { predictionDirection: p.direction, predictionConfidence: p.directionConfidence, predictionProbabilityUp: p.probabilityUp, predictionAt: new Date(p.at) }
    : { predictionDirection: "NONE", predictionConfidence: null, predictionProbabilityUp: null, predictionAt: null };
}

/** Record new BUY signals and follow the open ones. Safe to call any time; does nothing useful outside market hours. */
/**
 * V2.4: a BUY / SELL message is an actionable recommendation. Under VALIDATION_GATE=ENFORCE only a strategy with an
 * actionable (VALIDATED + APPROVED) status may send one; the signal is still recorded and followed as research evidence.
 */
export function signalAlertsAllowed(experiment: string, now: number): boolean {
  return usageAllowed(experimentValidation({ source: experiment, lifecycleState: null, now }), "ACTIONABLE");
}

export async function runRadarSignalPass(now = Date.now()): Promise<{ recorded: number; closed: number }> {
  const tradeDate = istDateKey(new Date(now));
  const minutes = istMinutes(now);
  let recorded = 0, closed = 0;
  const alerts: ChannelAlert[] = [];
  const lossById = new Map<string, number | null>();
  // 1. Follow open signals (also closes any left open from an earlier day at their last price).
  const open = await prisma.optionsRadarSignal.findMany({ where: { status: "OPEN" } });
  const prices = open.length ? await exitPrices(open.map((row) => row.instrumentKey), now) : new Map();
  for (const row of open) {
    const quote = prices.get(row.instrumentKey);
    const ukey = keyForUnderlyingSymbol(row.symbol);
    const underlying = ukey ? getCurrentTick(ukey)?.ltp ?? null : null;
    const stale = row.tradeDate < tradeDate;
    const step = stale ? { peakPremium: row.peakPremium, exit: { reason: "15:15 exit" } } : settleStep(row, quote?.price ?? null, underlying, now);
    const exitPrice = quote && !stale ? quote.price : row.lastPremium;
    if (step.exit && exitPrice !== null) {
      const done = await prisma.optionsRadarSignal.update({ where: { id: row.id }, data: { status: "CLOSED", exitPremium: r2(exitPrice), exitAt: new Date(stale ? row.lastPremiumAt?.getTime() ?? now : now), exitReason: step.exit.reason,
        netPnl: signalNet(row.entryPremium, exitPrice, row.lotSize), peakPremium: step.peakPremium, lastPremium: r2(exitPrice), lastPremiumAt: new Date(quote?.at ?? now) } });
      closed += 1;
      // A SELL message only for signals that got a BUY message (shown, not WEAK) and only on the day.
      if (!stale && !done.hidden && done.verdict !== "WEAK" && signalAlertsAllowed(done.experiment, now)) { const alert = sellAlert(done); alerts.push(alert); lossById.set(alert.id, signalLossAtStop(done)); }
    } else if (quote) {
      await prisma.optionsRadarSignal.update({ where: { id: row.id }, data: { lastPremium: r2(quote.price), lastPremiumAt: new Date(quote.at), peakPremium: step.peakPremium } });
    }
  }
  // 2. Compute the live signals and record new BUY signals.
  const data = await autoSignalsNow(now);
  cache = { at: now, data };
  if (minutes < GAP_FADE_EXIT_AT && isIndianMarketOpen(new Date(now))) {
    const today = await prisma.optionsRadarSignal.findMany({ where: { tradeDate }, select: { symbol: true, experiment: true, status: true, exitAt: true } });
    for (const s of data.signals.filter(isBuy)) {
      const c = s.contract;
      const key = signalKeyFor(s, tradeDate, minutes);
      if (!c || !key || !shouldRecord(s, today, now)) continue;
      try {
        const created = await prisma.optionsRadarSignal.create({ data: signalRowData(s, key, tradeDate, now) });
        today.push({ symbol: s.symbol, experiment: s.experiment, status: "OPEN", exitAt: null });
        recorded += 1;
        if (created.verdict !== "WEAK" && signalAlertsAllowed(created.experiment, now)) { const alert = buyAlert(created); alerts.push(alert); lossById.set(alert.id, signalLossAtStop(created)); }
      } catch (err) {
        if (!(err instanceof Error && /Unique constraint/i.test(err.message))) logger.warn({ err, key }, "Radar signals: could not record a signal");
      }
    }
    // E2: signals a quality rule kept off the screen - same slot rules, recorded as hidden with the reason, no messages.
    if (signalQualityConfig().logHiddenSignals) {
      for (const s of data.hidden ?? []) {
        const key = signalKeyFor(s, tradeDate, minutes);
        if (!s.contract || !key || !shouldRecord(s, today, now)) continue;
        try {
          await prisma.optionsRadarSignal.create({ data: { ...signalRowData(s, key, tradeDate, now), hidden: true, hiddenReason: s.hiddenReason } });
          today.push({ symbol: s.symbol, experiment: s.experiment, status: "OPEN", exitAt: null });
          recorded += 1;
        } catch (err) {
          if (!(err instanceof Error && /Unique constraint/i.test(err.message))) logger.warn({ err, key }, "Radar signals: could not record a hidden signal");
        }
      }
    }
  }
  if (alerts.length) void notifyOptedIn(alerts, lossById);
  if (recorded || closed) logger.info({ recorded, closed }, "Options Radar signal pass");
  return { recorded, closed };
}

type Agg = { trades: number; winPct: number | null; net: number; profitFactor: number | null };
function agg(nets: number[]): Agg {
  const w = nets.filter((x) => x > 0), l = nets.filter((x) => x < 0);
  const gl = -l.reduce((a, b) => a + b, 0);
  return { trades: nets.length, winPct: nets.length ? Math.round((100 * w.length) / nets.length) : null, net: Math.round(nets.reduce((a, b) => a + b, 0)), profitFactor: gl > 0 ? r2(w.reduce((a, b) => a + b, 0) / gl) : null };
}

/** Live record of the Radar's own signals (real option prices, 1 lot after charges): all, per signal x side, per today's verdict, last 30 days. Pure. */
export function radarRecord(rows: Array<Pick<RadarSignalRow, "experiment" | "optionType" | "verdict" | "netPnl" | "tradeDate">>, today: string) {
  const closed = rows.filter((row) => row.netPnl !== null);
  const nets = (xs: typeof closed) => xs.map((row) => row.netPnl as number);
  const since = new Date(Date.parse(`${today}T00:00:00Z`) - 30 * 86_400_000).toISOString().slice(0, 10);
  const bySignal = Object.fromEntries((["MIDDAY_MOMENTUM", "GAP_FADE", "INDICATOR"] as Experiment[]).map((e) => [e, {
    calls: agg(nets(closed.filter((row) => row.experiment === e && row.optionType === "CE"))),
    puts: agg(nets(closed.filter((row) => row.experiment === e && row.optionType === "PE"))),
  }]));
  const byVerdict = Object.fromEntries(["STRONG", "OK", "WEAK"].map((v) => [v, agg(nets(closed.filter((row) => row.verdict === v)))]));
  return {
    since: closed.length ? closed.map((row) => row.tradeDate).sort()[0] : null,
    all: agg(nets(closed)), last30Days: agg(nets(closed.filter((row) => row.tradeDate >= since))), today: agg(nets(closed.filter((row) => row.tradeDate === today))),
    calls: agg(nets(closed.filter((row) => row.optionType === "CE"))), puts: agg(nets(closed.filter((row) => row.optionType === "PE"))),
    bySignal, byVerdict,
    research: AUTO_SIGNAL_EVIDENCE,
  };
}

/** E2: how the signals each quality rule hid went (real option prices, followed like shown ones). Pure. */
export function hiddenRecord(rows: Array<Pick<RadarSignalRow, "netPnl"> & { hiddenReason?: string | null }>) {
  const closed = rows.filter((row) => row.netPnl !== null);
  const reasons = [...new Set(closed.map((row) => row.hiddenReason ?? "UNKNOWN"))].sort();
  return { all: agg(closed.map((row) => row.netPnl as number)), byReason: Object.fromEntries(reasons.map((r) => [r, agg(closed.filter((row) => (row.hiddenReason ?? "UNKNOWN") === r).map((row) => row.netPnl as number))])) };
}

let viewCache: { at: number; view: Awaited<ReturnType<typeof buildView>> } | null = null;
/** What the Radar panel shows - the same for every viewer, so built at most every VIEW_TTL_MS and shared. */
export async function radarSignalsView(now = Date.now()) {
  if (viewCache && now - viewCache.at < VIEW_TTL_MS) return viewCache.view;
  const view = await buildView(now);
  viewCache = { at: now, view };
  return view;
}

type ReconcileRow = Pick<RadarSignalRow, "symbol" | "experiment" | "optionType" | "signalKey" | "tradeDate" | "shownAt" | "entryPremium" | "lastPremium" | "status" | "exitAt">
  & Partial<Pick<RadarSignalRow, "instrumentKey" | "contractLabel" | "lotSize" | "targetPremium" | "stopPremium" | "indexStop" | "verdict" | "hidden" | "hiddenReason">>;

/** A live card for a signal already logged: the logged contract and levels - the ones its BUY / SELL alerts use. Pure. */
function asLogged(s: AutoSignal, row: ReconcileRow): AutoSignal {
  const c = s.contract;
  if (!c || !row.instrumentKey || !row.contractLabel || !row.lotSize) return s;
  const entry = row.entryPremium, lot = row.lotSize;
  const target = row.targetPremium ?? null, stop = row.stopPremium ?? null;
  const optionStop = s.experiment === "INDICATOR";
  // The logged price is what the card quotes; the live bid / ask stay on it (D2 current bid, B2 chase check).
  const contract = { ...c, instrumentKey: row.instrumentKey, tradingName: row.contractLabel, premium: entry, ask: c.ask, bid: c.bid, lotSize: lot, costPerLot: Math.round(entry * lot),
    targetPremium: target, stopPremium: optionStop ? stop : null, maxBuyPrice: r2(entry * (1 + MAX_CHASE)), trailFrom: c.trailFrom !== null ? r2(entry * (1 + MOMENTUM_KEEP_ARM)) : null };
  const verdict = row.verdict === "STRONG" || row.verdict === "OK" || row.verdict === "WEAK" ? row.verdict : s.today?.verdict ?? "OK";
  const today = s.today ? { ...s.today, verdict,
    profitAtTarget: target !== null ? signalNet(entry, target, lot) : null,
    lossAtStop: stop !== null ? -signalNet(entry, stop, lot) : null,
    rewardRisk: target !== null && stop !== null && entry - stop > 0 ? r2((target - entry) / (entry - stop)) : null,
    stopOptionPrice: stop } : undefined;
  return { ...s, indexStop: row.indexStop ?? s.indexStop, contract, today };
}

/**
 * Keep "What to buy now" consistent with today's signal log, so a manual buyer is never told to buy something that
 * gets no SELL message, or something that conflicts with a signal still open:
 *  - a live BUY that is already logged is shown with the logged contract and prices while it can still be bought
 *    (buy window + at most MAX_CHASE above the logged price - the same rule as TodaySignals' canStillBuy), else WAIT;
 *  - a live BUY that will not be logged (an opposite signal of the same kind still open on the index, the indicator's
 *    15-minute wait after an exit, or this check's slot already used) is WAIT.
 * Pure.
 */
export function reconcileLiveSignalsWithToday(signals: AutoSignal[], todayRows: ReconcileRow[], now: number): Array<AutoSignal & { firstShown?: { at: string; premium: number } }> {
  const openRows = todayRows.filter((row) => row.status === "OPEN");
  const usedKeys = new Set(todayRows.map((row) => row.signalKey));
  const at = (d: Date) => hhmm(istMinutes(d.getTime()));
  const side = (o: string) => (o === "CE" ? "call" : "put");
  const wait = (s: AutoSignal, reason: string): AutoSignal => ({ ...s, action: "WAIT", reason, contract: null, today: undefined, rank: undefined });
  const updated = signals.map((s) => {
    if (s.action !== "BUY_CALL" && s.action !== "BUY_PUT") return s;
    const optionType = s.action === "BUY_CALL" ? "CE" : "PE";
    // Decided once per slot: a signal first logged as hidden stays hidden while it is open (anything shown is logged).
    const openHidden = openRows.find((r) => r.hidden && r.symbol === s.symbol && r.experiment === s.experiment);
    if (openHidden) return { ...wait(s, `Not shown at ${at(openHidden.shownAt)} (${(openHidden.hiddenReason ?? "rule").toLowerCase().replace(/_/g, " ")}) - it is followed in the background only`), hiddenReason: (openHidden.hiddenReason ?? undefined) as AutoSignal["hiddenReason"] };
    const openSame = openRows.find((r) => !r.hidden && r.symbol === s.symbol && r.experiment === s.experiment && r.optionType === optionType);
    if (openSame) {
      const maxBuy = openSame.entryPremium * (1 + MAX_CHASE);
      // B2: the live ask (what a buyer pays now), else the last followed price.
      const chase = signalQualityConfig().chaseGate;
      const liveAsk = s.contract?.ask ?? null;
      const price = chase ? liveAsk ?? openSame.lastPremium ?? null : openSame.lastPremium ?? null;
      if (now >= buyUntilFor(openSame).getTime()) return wait(s, `Shown at ${at(openSame.shownAt)} at ₹${openSame.entryPremium.toFixed(2)} - too late to buy now (only for people who already bought it)`);
      if (price !== null && price > maxBuy) {
        const moved = wait(s, `${chase ? "PRICE MOVED - setup no longer valid: " : ""}shown at ${at(openSame.shownAt)} at ₹${openSame.entryPremium.toFixed(2)}, the price is now above the most to pay (₹${r2(maxBuy).toFixed(2)})`);
        return chase ? { ...moved, state: "PRICE_MOVED" as const, lockable: false } : moved;
      }
      const logged = asLogged(s, openSame);
      const st = entryState({ signalPrice: openSame.entryPremium, liveAsk, quoteAt: s.contract?.quoteAt ?? null, now });
      return { ...logged, validUntil: at(buyUntilFor(openSame)), firstShown: { at: openSame.shownAt.toISOString(), premium: openSame.entryPremium }, state: st.state, stateDetail: st.detail, lockable: st.state === "SETUP_QUALIFIED" };
    }
    const openOther = openRows.find((r) => !r.hidden && r.symbol === s.symbol && r.experiment === s.experiment);
    if (openOther) return wait(s, `The ${s.symbol} ${side(openOther.optionType)} from ${at(openOther.shownAt)} is still open - no opposite ${side(optionType)} until it closes`);
    if (s.experiment === "INDICATOR") {
      const recentClosed = todayRows
        .filter((r) => r.symbol === s.symbol && r.experiment === "INDICATOR" && r.status === "CLOSED" && r.exitAt !== null)
        .sort((a, b) => (b.exitAt?.getTime() ?? 0) - (a.exitAt?.getTime() ?? 0))[0];
      if (recentClosed?.exitAt && now - recentClosed.exitAt.getTime() < INDICATOR_COOLDOWN_MS) {
        const minsLeft = Math.max(1, Math.ceil((INDICATOR_COOLDOWN_MS - (now - recentClosed.exitAt.getTime())) / 60_000));
        return wait(s, `Cooldown after the last ${side(recentClosed.optionType)} closed - ${minsLeft} min left (avoids buying straight back in)`);
      }
    }
    const key = signalKeyFor(s, istDateKey(new Date(now)), istMinutes(now));
    if (key && usedKeys.has(key)) {
      const done = todayRows.find((r) => r.signalKey === key);
      return wait(s, `Already signalled at ${done ? at(done.shownAt) : "this check"} and closed - the next chance is the next check`);
    }
    // A new signal the next pass logs: the indicator can be bought for INDICATOR_BUY_WINDOW_MS from now.
    return s.experiment === "INDICATOR" && !s.validUntil ? { ...s, validUntil: at(new Date(now + INDICATOR_BUY_WINDOW_MS)) } : s;
  });
  // Card fields (label, ticket) for every row; a logged signal keeps the entry state worked out above.
  return rankSignals(updated).map((s) => {
    const d = decorateBuy(s, now);
    return s.state ? { ...d, state: s.state, stateDetail: s.stateDetail ?? null, lockable: s.lockable } : d;
  });
}

/** Bid / ask now; once the market is shut, the last price stands in. Null while the market is open and prices are old. */
const optionQuote = async (key: string) => {
  const open = isIndianMarketOpen(new Date());
  const tick = getCurrentTick(key);
  return !tick || (open && isTickStale(tick, TODAY_QUOTE_MAX_AGE_MS)) ? null : { bid: tick.bid ?? (open ? null : tick.ltp), ask: tick.ask ?? (open ? null : tick.ltp) };
};
const futuresQuote = async (key: string) => {
  const open = isIndianMarketOpen(new Date());
  const q = await getQuoteByKey(key);
  return !q || (open && !q.fresh) ? null : { bid: q.bid ?? (open ? null : q.ltp), ask: q.ask ?? (open ? null : q.ltp) };
};

/** Everything that was Ready today - options and futures, indices and stocks - newest first. */
async function readyToday(tradeDate: string, now: number): Promise<TodaySignalDto[]> {
  const readyNow = new Set(radarSnapshot().predictions.filter((p) => p.classification.status === "READY").map((p) => `${p.instrument}|${p.profile}|${p.classification.direction}`));
  const futures = filteredRows({ from: tradeDate, to: tradeDate }).then((rows) => todayFutures(rows, readyNow, futuresQuote, now)).catch((err) => {
    logger.warn({ err }, "Today's futures signals unavailable");
    return [] as TodaySignalDto[];
  });
  return [...(await todayReadySignals(optionQuote, now)), ...(await futures)].sort((a, b) => b.shownAt.localeCompare(a.shownAt));
}

/** Live checks (cached from the last pass, else computed now), today's logged signals with live P&L / exits, past days, and the record. */
async function buildView(now: number) {
  const tradeDate = istDateKey(new Date(now));
  const data = cache && now - cache.at < 2 * PASS_MS ? cache.data : await autoSignalsNow(now);
  const [todayAll, allRows, pastRows] = await Promise.all([
    prisma.optionsRadarSignal.findMany({ where: { tradeDate }, orderBy: { shownAt: "desc" } }),
    prisma.optionsRadarSignal.findMany({ where: { status: "CLOSED" }, select: { experiment: true, optionType: true, verdict: true, netPnl: true, tradeDate: true, exitAt: true, hidden: true, hiddenReason: true } }),
    prisma.optionsRadarSignal.findMany({ where: { status: "CLOSED", hidden: false, tradeDate: { lt: tradeDate } }, orderBy: { shownAt: "desc" }, take: 60 }),
  ]);
  // The record users see is the signals they were shown; hidden ones are reported apart (E2).
  const todayRows = todayAll.filter((row) => !row.hidden);
  const all = allRows.filter((row) => !row.hidden);
  const pastSignals = pastRows.map((row) => ({ id: row.id, tradeDate: row.tradeDate, shownAt: row.shownAt.toISOString(), symbol: row.symbol, experiment: row.experiment, optionType: row.optionType, contract: row.contractLabel,
    verdict: row.verdict, entryPremium: row.entryPremium, exitPremium: row.exitPremium, exitAt: row.exitAt?.toISOString() ?? null, exitReason: row.exitReason, netPnl: row.netPnl }));
  // V2.3 central validation engine: each signal carries its strategy's trading status (and the auto-pilot lifecycle -
  // a suspended strategy's signals say so). VALIDATION_GATE=ENFORCE: unvalidated signals are not offered for purchase.
  const lifecycles = await loadLifecycles().catch(() => new Map<string, { state: string }>());
  const validationOf = (experiment: string) => experimentValidation({ source: experiment, lifecycleState: lifecycles.get(strategyKeyOf(experiment))?.state ?? null, now });
  const enforce = validationGateMode() === "ENFORCE";
  // VALIDATION_GATE=TODAY: a followed signal may still be bought only while it is in profit after charges today, and
  // never when its strategy is suspended by the circuit breaker.
  const todayMode = validationGateMode() === "TODAY";
  const todayHold = (row: { entryPremium: number; lastPremium: number | null; lotSize: number } | undefined, suspended: boolean): string | null => {
    if (!todayMode) return null;
    if (suspended) return "Suspended by the circuit breaker";
    const net = row && row.lastPremium !== null ? signalNet(row.entryPremium, row.lastPremium, row.lotSize) : null;
    return net !== null && net > 0 ? null : "TODAY_NOT_IN_PROFIT: not in profit after charges today yet";
  };
  const todaySignals = todayRows.map((row) => {
    const price = row.status === "OPEN" ? row.lastPremium : row.exitPremium;
    const buyUntil = buyUntilFor(row);
    const validation = validationOf(row.experiment);
    const canStillBuy = row.status === "OPEN" && now < buyUntil.getTime() && (price === null || price <= row.entryPremium * (1 + MAX_CHASE)) && !(enforce && validationHold(validation)) && !todayHold(row, validation.tradingStatus === "SUSPENDED");
    return {
      id: row.id, symbol: row.symbol, experiment: row.experiment, optionType: row.optionType, contract: row.contractLabel, lotSize: row.lotSize, shownAt: row.shownAt.toISOString(),
      entryPremium: row.entryPremium, targetPremium: row.targetPremium, stopPremium: row.stopPremium, indexStop: row.indexStop, verdict: row.verdict, status: row.status,
      price, priceAt: (row.status === "OPEN" ? row.lastPremiumAt : row.exitAt)?.toISOString() ?? null,
      pnl: row.status === "OPEN" ? (price !== null ? signalNet(row.entryPremium, price, row.lotSize) : null) : row.netPnl,
      action: row.status === "OPEN" ? "HOLD" : "EXITED", exitReason: row.exitReason, exitAt: row.exitAt?.toISOString() ?? null,
      buyUntil: buyUntil.toISOString(), canStillBuy, maxBuyPrice: r2(row.entryPremium * (1 + MAX_CHASE)),
      ...(validationLabel(validation) ? { validation: validationLabel(validation)! } : {}),
    };
  });
  const signals = reconcileLiveSignalsWithToday(data.signals, todayAll, now).map((sig) => {
    const validation = validationOf(sig.experiment);
    const held = enforce ? validationHold(validation) : todayHold(todayRows.find((r) => r.status === "OPEN" && r.symbol === sig.symbol && r.experiment === sig.experiment), validation.tradingStatus === "SUSPENDED");
    return validationLabel(validation) ? { ...sig, validation: validationLabel(validation)!, ...(held ? { notValidated: held } : {}) } : sig;
  });
  const todayReady = await readyToday(tradeDate, now);
  return { asOf: data.asOf, minutesIst: data.minutesIst, nextChance: nextChance(istMinutes(now), tradeDate), nextCheck: nextCheckInfo(istMinutes(now), tradeDate), dataStatus: data.dataStatus, eventToday: data.eventToday, guide: MONEY_GUIDE, signals, todaySignals, todayReady, pastSignals,
    record: { ...radarRecord(all, tradeDate), losingStreak: losingStreak(all), hidden: hiddenRecord(allRows.filter((row) => row.hidden && !row.experiment.startsWith("SHADOW_"))), basis: "Real option quotes from this log, 1 lot after charges - separate from the research numbers (model prices)" } };
}

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
/** Starts the once-a-minute Radar signal pass (market hours only; a no-op otherwise). */
export function startRadarSignals(intervalMs = PASS_MS): void {
  if (timer) return;
  timer = setInterval(() => {
    const now = Date.now();
    const minutes = istMinutes(now);
    if (running || !isIndianMarketOpen(new Date(now)) || minutes > GAP_FADE_EXIT_AT + 5) return;
    running = true;
    void runRadarSignalPass(now).catch((err) => logger.warn({ err }, "Radar signal pass failed")).finally(() => { running = false; });
  }, intervalMs);
}
export function stopRadarSignals(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
