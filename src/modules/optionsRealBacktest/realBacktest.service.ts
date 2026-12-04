import { prisma } from "../../config/database.js";
import { logger } from "../../utils/logger.js";
import { istDateKey } from "../../utils/marketHours.js";
import { estimateTransactionCost } from "../../services/payoff.service.js";
import { edgeVerdict, featuresAt, loadCompletedDailyBars, settle, summarize, type BacktestTrade } from "../../services/backtest.service.js";
import { predict } from "../../services/predictionEngine.service.js";
import { getOptionDailyQuotes, quoteKey, type OptionDailyQuoteRow } from "../../services/optionHistory.service.js";
import { getRealCloseQuotes } from "./closeBuilder.js";
import type { StrategyLegDto } from "../../models/strategy.model.js";
import { buildRealTrade, type RealTrade, type SkipReason } from "./realTrade.js";

/**
 * Options backtest on REAL recorded option prices (admin). Read-only reuse of the existing options services: the live
 * prediction engine decides each day, the recorded closing chain prices the trade, and the modelled backtest's own
 * settle() prices the SAME decision with Black-Scholes - so every real trade has a modelled twin to compare against.
 * Nothing in the options engine is changed.
 */

const HISTORY_DAYS = 400;
const WARMUP_BARS = 60;

export const ASSUMPTIONS = [
  "Decisions come from the live options prediction engine with its default parameters, fed only with daily bars up to each decision day.",
  "Trades are priced on REAL recorded closing quotes: entry at ask (buy) / bid (sell), exit at bid / ask - the spread is paid twice.",
  "Closing quote = each contract's last two-sided snapshot before 15:30 IST. The live feed sends no underlying price with option ticks, so it is taken from the underlying's own snapshot at most 2 minutes earlier; none that close -> the quote is dropped.",
  "Same structures as the modelled backtest (bull call spread / bear put spread / iron condor at ±1σ), strikes snapped to recorded strikes.",
  "Held to the exit day; a contract expiring that day settles at intrinsic value on the underlying close. Stock options are physically settled in reality.",
  "A missing quote skips the trade (counted) - no price is ever filled in. Charges at today's options rates; today's lot size.",
  "The modelled twin is the existing backtest's own settle() for the same decision (Black-Scholes at realised volatility).",
];

function costPerUnitFor(lotSize: number) {
  return (legs: Array<{ action: "BUY" | "SELL"; optionType: "CE" | "PE"; strike: number; premium: number }>) => {
    const dto = legs.map((l) => ({ action: l.action, optionType: l.optionType, strike: l.strike, ltp: l.premium, entryPrice: l.premium, expiry: "", instrumentKey: "", symbol: "", bid: null, ask: null, volume: null, oi: null, lotSize })) as unknown as StrategyLegDto[];
    return estimateTransactionCost(dto, lotSize) / lotSize;
  };
}

const asBacktestTrade = (t: RealTrade): BacktestTrade => ({
  date: t.date, direction: t.direction, probabilityUp: t.probabilityUp, strategy: t.strategy, returnPercent: t.returnPercent,
  directionHit: t.directionHit, inExpectedRange: t.inExpectedRange, pnlPercent: t.pnlPercent, grossPnlPercent: t.grossPnlPercent, costPercent: t.costPercent,
});

const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
const r4 = (x: number | null) => (x === null ? null : Math.round(x * 10000) / 10000);

export async function runRealOptionsBacktest(input: { symbols?: string[]; horizonDays?: number } = {}) {
  const horizon = input.horizonDays ?? 5;
  const today = istDateKey(new Date());
  const from = istDateKey(new Date(Date.now() - HISTORY_DAYS * 86_400_000));
  const load = async (underlyingSymbol?: string) => {
    const range = { from, to: today, ...(underlyingSymbol ? { underlyingSymbol } : {}) };
    return { history: await getOptionDailyQuotes(range), rebuilt: await getRealCloseQuotes(range) };
  };
  const loaded = input.symbols?.length ? await Promise.all(input.symbols.map((s) => load(s))) : [await load()];
  // OptionDailyQuote (the existing history) wins where both have a contract-day; the rebuilt quotes fill the rest.
  const merged = new Map<string, OptionDailyQuoteRow>();
  let rebuiltUsed = 0;
  for (const l of loaded) for (const q of l.rebuilt) merged.set(quoteKey(q), q);
  rebuiltUsed = merged.size;
  for (const l of loaded) for (const q of l.history) { if (merged.has(quoteKey(q))) rebuiltUsed--; merged.set(quoteKey(q), q); }
  const quotes = [...merged.values()];
  const bySymbol = new Map<string, Map<string, OptionDailyQuoteRow[]>>();
  for (const q of quotes) {
    const days = bySymbol.get(q.underlyingSymbol) ?? new Map<string, OptionDailyQuoteRow[]>();
    days.set(q.date, [...(days.get(q.date) ?? []), q]);
    bySymbol.set(q.underlyingSymbol, days);
  }
  const recordedDays = [...new Set(quotes.map((q) => q.date))].sort();

  const pairs: Array<{ real: RealTrade; model: BacktestTrade }> = [];
  const skipped: Record<SkipReason | "NO_BARS" | "TOO_RECENT", number> = { UNCERTAIN: 0, NO_RANGE: 0, NO_CHAIN: 0, NO_EXPIRY: 0, NO_STRIKES: 0, NO_EXIT_QUOTE: 0, NO_BARS: 0, TOO_RECENT: 0 };
  let decisions = 0;
  for (const [symbol, days] of bySymbol) {
    let bars;
    try {
      bars = (await loadCompletedDailyBars(symbol, new Date(Date.parse(`${from}T00:00:00Z`) - HISTORY_DAYS * 86_400_000), new Date())).bars;
    } catch (error) {
      logger.warn({ error, symbol }, "Real options backtest: no daily bars");
      skipped.NO_BARS += days.size;
      continue;
    }
    const index = new Map(bars.map((b, i) => [b.date, i]));
    const lot = (await prisma.instrument.findFirst({ where: { underlyingSymbol: symbol, instrumentType: "OPTION", isActive: true }, select: { lotSize: true } }))?.lotSize ?? 1;
    const costPerUnit = costPerUnitFor(lot);
    for (const [date, chain] of [...days.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const t = index.get(date);
      if (t === undefined || t < WARMUP_BARS) { skipped.NO_BARS++; continue; }
      if (t + horizon >= bars.length) { skipped.TOO_RECENT++; continue; }
      decisions++;
      const prediction = predict(featuresAt(bars.slice(0, t + 1), horizon));
      const exitDate = bars[t + horizon].date;
      const result = buildRealTrade({ symbol, date, exitDate, prediction, spot: bars[t].close, exitSpot: bars[t + horizon].close, chainEntry: chain, chainExit: days.get(exitDate) ?? [], costPerUnit });
      if ("skip" in result) { skipped[result.skip]++; continue; }
      pairs.push({ real: result.trade, model: settle(bars, t, horizon, prediction, undefined, lot) });
    }
  }

  const group = (list: typeof pairs) => {
    const realStats = summarize(list.map((p) => asBacktestTrade(p.real)));
    const modelStats = summarize(list.map((p) => p.model));
    const diffs = list.filter((p) => p.model.pnlPercent !== null).map((p) => p.real.pnlPercent - (p.model.pnlPercent as number));
    return {
      real: realStats,
      modelled: modelStats,
      verdict: edgeVerdict(realStats, null, []),
      modelError: { trades: diffs.length, meanBiasPercent: r4(mean(diffs)), meanAbsErrorPercent: r4(mean(diffs.map(Math.abs))) },
    };
  };
  const strategies = [...new Set(pairs.map((p) => p.real.strategy))];
  return {
    horizonDays: horizon,
    coverage: {
      underlyingsWithQuotes: bySymbol.size,
      recordedDays: recordedDays.length,
      firstDay: recordedDays[0] ?? null,
      lastDay: recordedDays[recordedDays.length - 1] ?? null,
      decisions,
      trades: pairs.length,
      skipped,
      quoteSources: { optionHistory: quotes.length - rebuiltUsed, rebuilt: rebuiltUsed },
    },
    overall: group(pairs),
    byStrategy: Object.fromEntries(strategies.map((s) => [s, group(pairs.filter((p) => p.real.strategy === s))])),
    assumptions: ASSUMPTIONS,
    sampleTrades: pairs.slice(-100).reverse().map((p) => ({ ...p.real, modelledPnlPercent: p.model.pnlPercent })),
  };
}
