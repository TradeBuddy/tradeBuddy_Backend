import { logger } from "../utils/logger.js";
import { istDateKey } from "../utils/marketHours.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import * as candleRepository from "../repositories/candle.repository.js";

/**
 * Data-driven peer groups (audit: "sector list is hard-coded"): each
 * tracked stock's peers are the tracked names whose daily returns have been
 * most correlated with it over the last LOOKBACK_DAYS - recomputed daily
 * from stored candles, so they follow how names actually trade together
 * instead of a fixed classification. The static sector map stays only as a
 * fallback when there isn't enough candle history.
 */
const LOOKBACK_DAYS = 90;
const MIN_OVERLAP = 30;
export const MIN_CORRELATION = 0.5;
const MAX_PEERS = 8;

export function dailyReturns(closes: Array<{ date: string; close: number }>): Map<string, number> {
  const sorted = [...closes].sort((a, b) => a.date.localeCompare(b.date));
  const out = new Map<string, number>();
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i - 1].close > 0 && sorted[i].close > 0) out.set(sorted[i].date, Math.log(sorted[i].close / sorted[i - 1].close));
  }
  return out;
}

export function correlation(a: Map<string, number>, b: Map<string, number>): { rho: number; overlap: number } | null {
  const days = [...a.keys()].filter((day) => b.has(day));
  if (days.length < MIN_OVERLAP) return null;
  const x = days.map((day) => a.get(day) as number);
  const y = days.map((day) => b.get(day) as number);
  const mean = (values: number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;
  const mx = mean(x);
  const my = mean(y);
  let cov = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < days.length; i++) {
    cov += (x[i] - mx) * (y[i] - my);
    vx += (x[i] - mx) ** 2;
    vy += (y[i] - my) ** 2;
  }
  return vx > 0 && vy > 0 ? { rho: cov / Math.sqrt(vx * vy), overlap: days.length } : null;
}

/** Pure: most-correlated peers for every symbol. */
export function computePeerGroups(returnsBySymbol: Map<string, Map<string, number>>): Map<string, Array<{ symbol: string; rho: number }>> {
  const symbols = [...returnsBySymbol.keys()];
  const groups = new Map<string, Array<{ symbol: string; rho: number }>>();
  for (const symbol of symbols) {
    const peers: Array<{ symbol: string; rho: number }> = [];
    for (const other of symbols) {
      if (other === symbol) continue;
      const result = correlation(returnsBySymbol.get(symbol) as Map<string, number>, returnsBySymbol.get(other) as Map<string, number>);
      if (result && result.rho >= MIN_CORRELATION) peers.push({ symbol: other, rho: Math.round(result.rho * 1000) / 1000 });
    }
    groups.set(symbol, peers.sort((a, b) => b.rho - a.rho).slice(0, MAX_PEERS));
  }
  return groups;
}

let cached: { day: string; groups: Map<string, Array<{ symbol: string; rho: number }>> } | null = null;
let loading: Promise<void> | null = null;

async function load(): Promise<void> {
  const tracked = (await instrumentRepository.findTrackedUnderlyings()).filter((instrument) => instrument.instrumentType === "EQUITY");
  const to = new Date();
  const from = new Date(to.getTime() - LOOKBACK_DAYS * 1.5 * 86_400_000);
  const returns = new Map<string, Map<string, number>>();
  for (const instrument of tracked) {
    const candles = await candleRepository.findRange(instrument.id, "day", from, to);
    if (candles.length > MIN_OVERLAP) {
      returns.set(instrument.underlyingSymbol ?? instrument.symbol, dailyReturns(candles.map((candle) => ({ date: istDateKey(candle.timestamp), close: Number(candle.close) }))));
    }
  }
  cached = { day: istDateKey(new Date()), groups: computePeerGroups(returns) };
  logger.info({ symbols: returns.size }, "Correlation peer groups recomputed");
}

/** Correlation peers for a symbol (empty when history is insufficient). Refreshes once a day in the background. */
export function getCorrelatedPeers(symbol: string): Array<{ symbol: string; rho: number }> {
  if ((!cached || cached.day !== istDateKey(new Date())) && !loading) {
    loading = load()
      .catch((error) => logger.warn({ error }, "Peer group computation failed - using the static sector map"))
      .finally(() => {
        loading = null;
      });
  }
  return cached?.groups.get(symbol.toUpperCase()) ?? cached?.groups.get(symbol) ?? [];
}

/** Test hook. */
export function setPeerGroupsForTests(groups: Map<string, Array<{ symbol: string; rho: number }>>): void {
  cached = { day: istDateKey(new Date()), groups };
}
