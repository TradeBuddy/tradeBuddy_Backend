import type { Bar } from "../types/futures.types.js";
import type { FuturesQuoteDto } from "../types/marketData.types.js";
import { isNum, midPrice } from "../calculations/core.js";
import { directionalRegime, trendRead, volatilityRegime } from "../calculations/regime.js";
import { consolidationBeforeLast, swings, zones } from "../calculations/structure.js";
import { slope } from "../indicators/series.js";
import { atr as atrSeries, historicalVolatility } from "../indicators/volatility.js";
import { macd, roc, rsi } from "../indicators/oscillators.js";
import { comparableRelativeVolume, relativeVolume, sessionVwap } from "../indicators/volume.js";
import type { Features, Profile } from "./types.js";

/**
 * Builds strategy features from CLOSED spot bars (entry / confirmation / primary timeframes, plus daily for the
 * volatility regime) and the live CURRENT-month futures quote. Pure.
 */

const last = <T>(xs: T[]): T | undefined => xs[xs.length - 1];
const lastNum = (xs: Array<number | null>): number | null => {
  const v = last(xs);
  return isNum(v) ? v : null;
};

export function buildFeatures(input: {
  underlying: string;
  segment: "INDEX" | "STOCK";
  profile: Profile;
  bars: { entry: Bar[]; confirmation: Bar[]; primary: Bar[]; daily: Bar[] };
  quote: FuturesQuoteDto;
  event: { available: boolean; blockingEvent: string | null };
  sector?: Features["sector"];
}): Features | null {
  const { bars, quote } = input;
  const entryBars = bars.entry;
  const lastBar = last(entryBars);
  if (!lastBar) return null;
  const closes = entryBars.map((b) => b.close);
  const atr = lastNum(atrSeries(entryBars, 14));
  const hasVolume = entryBars.every((b) => b.volume !== null);
  const vols = entryBars.map((b) => b.volume);

  const vwapSeries = input.profile === "INTRADAY" && hasVolume ? sessionVwap(entryBars) : [];
  const vwap = lastNum(vwapSeries);
  const tEntry = trendRead(entryBars);
  const close = lastBar.close;
  const allSwings = swings(entryBars.slice(-100));
  const swingLow = [...allSwings].reverse().find((s) => s.kind === "LOW" && s.price < close)?.price ?? null;
  const swingHigh = [...allSwings].reverse().find((s) => s.kind === "HIGH" && s.price > close)?.price ?? null;

  let recentVolumeRatio: number | null = null;
  if (hasVolume && vols.length >= 23) {
    const recent = (vols.slice(-3) as number[]).reduce((s, v) => s + v, 0) / 3;
    const base = (vols.slice(-23, -3) as number[]).reduce((s, v) => s + v, 0) / 20;
    recentVolumeRatio = base > 0 ? recent / base : null;
  }

  // Basis offset for converting spot-chart levels to futures prices: only when the market-data layer judged spot
  // and futures comparable (quote.basis non-null). Reference = the price basis was computed on.
  const mid = midPrice(quote.bid, quote.ask);
  const futuresRef = quote.basisPriceSource === "MID" && mid !== null ? mid : quote.ltp;
  const basisOffset = quote.basis;

  const confirmation = trendRead(bars.confirmation);
  return {
    underlying: input.underlying,
    segment: input.segment,
    profile: input.profile,
    entryBars,
    entry: {
      close,
      prevHigh: entryBars.length >= 2 ? entryBars[entryBars.length - 2].high : null,
      prevLow: entryBars.length >= 2 ? entryBars[entryBars.length - 2].low : null,
      atr,
      rsi: lastNum(rsi(closes, 14)),
      macdHistogram: lastNum(macd(closes).histogram),
      roc: lastNum(roc(closes, 12)),
      // Spec §11: volume vs the SAME time slot of the previous 20 sessions (a midday bar isn't compared with the open);
      // the plain 20-bar baseline only where a slot lacks that history.
      rvol: hasVolume ? lastNum(comparableRelativeVolume(entryBars, 20)) ?? lastNum(relativeVolume(entryBars, 20)) : null,
      recentVolumeRatio,
      vwap,
      vwapSlope: vwapSeries.length ? lastNum(slope(vwapSeries, 3)) : null,
      ema21: tEntry.ema21,
      ema50: tEntry.ema50,
      lastSwingLow: swingLow,
      lastSwingHigh: swingHigh,
    },
    trend: { entry: tEntry, confirmation, primary: trendRead(bars.primary) },
    directionalRegime: directionalRegime(confirmation),
    volatilityRegime: volatilityRegime(bars.daily).regime,
    realisedVol20: lastNum(historicalVolatility(bars.daily.map((b) => b.close), 20, 252)),
    zones: isNum(atr) ? zones(entryBars, atr, close) : [],
    consolidation: isNum(atr) ? consolidationBeforeLast(entryBars, atr) : null,
    oi: {
      daily: quote.oiBuildup,
      intraday: quote.intradayBuildup.classification,
      intradayConfirmed: quote.intradayBuildup.confirmed,
      futuresChangePct: quote.changePct,
      oiChangePct: quote.oiChangePct,
    },
    quote: {
      futuresRef,
      spot: quote.spot,
      basisOffset,
      fairValueDeviationPct: quote.fairValueDeviationPct,
      spreadPct: quote.spreadPct,
      fresh: quote.fresh,
      lotSize: quote.lotSize,
      tickSize: quote.tickSize,
      expiry: quote.expiry,
      instrumentKey: quote.instrumentKey,
      tradingSymbol: quote.tradingSymbol,
    },
    event: input.event,
    sector: input.sector ?? null,
  };
}
