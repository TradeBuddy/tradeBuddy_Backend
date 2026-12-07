import type { StrategyLegDto, StrategyType } from "../models/strategy.model.js";
import type { ReplayCandidate, ReplayTick } from "./exitReplay.js";
import { computePayoff } from "./payoff.service.js";
import { buildExitPlan } from "./strategyGates.js";

/**
 * Turns a recorded recommendation (OpportunitySnapshot row) into a replayable trade: entered at the first
 * minute after it was generated where every leg has a quote, at executable prices (buy at the ask, sell at
 * the bid), with its payoff and exit plan rebuilt by the same functions the radar uses.
 */

const DAY_MS = 86_400_000;

/**
 * Option snapshots are recorded without the underlying's price, and a replay needs it (entry payoff, spot-based
 * rules). Fills each tick's missing `underlyingPrice` from the underlying's own minute series - its last price at or
 * before that minute, and never one older than `maxAgeMs` (a stale spot is left out, not carried forward). Pure.
 */
export function withUnderlyingPrice(ticks: ReplayTick[], spot: ReplayTick[], maxAgeMs = 5 * 60_000): ReplayTick[] {
  let j = -1;
  return ticks.map((tick) => {
    if (tick.underlyingPrice !== null && tick.underlyingPrice > 0) return tick;
    while (j + 1 < spot.length && spot[j + 1].at <= tick.at) j++;
    const s = j >= 0 ? spot[j] : null;
    return s && tick.at - s.at <= maxAgeMs && s.ltp > 0 ? { ...tick, underlyingPrice: s.ltp } : tick;
  });
}

/** The recommendation entered at the first minute after `generatedAt` where every leg has a quote. */
export function candidateFromRecommendation(row: { id: string; underlyingSymbol: string; strategy: string; legs: unknown; expiry: Date; generatedAt: Date }, series: Map<string, ReplayTick[]>, lots: number): ReplayCandidate | null {
  const legs = row.legs as StrategyLegDto[];
  if (!Array.isArray(legs) || legs.length === 0 || legs.some((leg) => leg.optionType === "EQ" || !leg.instrumentKey)) return null;
  const legSeries = legs.map((leg) => series.get(leg.instrumentKey) ?? []);
  if (legSeries.some((s) => s.length === 0)) return null;
  // The legs' own expiry (the earliest, for calendars / diagonals); the row's date is the fallback.
  const expiry = legs.map((leg) => String(leg.expiry ?? "").slice(0, 10)).filter(Boolean).sort()[0] ?? row.expiry.toISOString().slice(0, 10);
  for (const first of legSeries[0]) {
    if (first.at < row.generatedAt.getTime()) continue;
    const ticks = legSeries.map((s) => s.find((tick) => Math.abs(tick.at - first.at) <= 2 * 60_000) ?? null);
    if (ticks.some((tick) => tick === null)) continue;
    const priced = legs.map((leg, i) => {
      const tick = ticks[i]!;
      const price = leg.action === "BUY" ? tick.ask ?? tick.ltp : tick.bid ?? tick.ltp;
      return { ...leg, entryPrice: price, ltp: tick.ltp, bid: tick.bid ?? tick.ltp, ask: tick.ask ?? tick.ltp, iv: tick.iv ?? leg.iv, delta: tick.delta ?? leg.delta, expiry };
    });
    const spot = ticks.find((tick) => tick!.underlyingPrice)?.underlyingPrice ?? null;
    if (!spot) return null;
    const lotSize = legs[0].lotSize;
    const ivs = priced.map((leg) => leg.iv).filter((iv): iv is number => typeof iv === "number" && iv > 0);
    const daysToExpiry = Math.max(0.1, (Date.parse(`${expiry}T10:00:00.000Z`) - first.at) / DAY_MS);
    const strategy = row.strategy as StrategyType;
    const payoff = computePayoff(strategy, priced, lotSize, spot, { averageIv: ivs.length ? ivs.reduce((a, b) => a + b, 0) / ivs.length : null, daysToExpiry });
    const exitPlan = buildExitPlan({ strategy, legs: priced, payoff, lotSize, spot, support: null, resistance: null, expiry, now: first.at });
    return {
      id: row.id,
      underlyingSymbol: row.underlyingSymbol,
      strategy,
      legs: priced,
      lots,
      lotSize,
      expiry,
      exitPlan,
      maxLoss: payoff.netMaxLoss ?? payoff.maxLoss ?? null,
      maxProfit: payoff.netMaxProfit ?? payoff.maxProfit ?? null,
      enteredAt: first.at,
      spotAtEntry: spot,
      ivMean: ivs.length ? ivs.reduce((a, b) => a + b, 0) / ivs.length : null,
      expectedMovePercent: payoff.expectedMove?.percent ?? null,
    };
  }
  return null;
}
