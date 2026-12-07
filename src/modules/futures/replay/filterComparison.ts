import type { Bar } from "../types/futures.types.js";
import { barCloseTime } from "../calculations/candles.js";
import { marketTrendSeries } from "../calculations/regime.js";

/**
 * BUY/SELL direction-filter study (audit Phase 6). The live radar blocks any trend-following setup against NIFTY's
 * daily trend (AGAINST_MARKET_TREND). In a mostly bullish period that blocks most SELL setups - is that filter right,
 * or would another one do better? This module answers it from replayed trades only:
 *
 *   population  every setup the production strategies would have made READY with the market-trend filter OFF (the
 *               replay scans a second set for this), simulated on the original plan after slippage and charges
 *   filters     NONE, A NIFTY trend (current), B the instrument's own trend, C both, D sector + instrument, E relative
 *               strength / weakness vs NIFTY - each one a subset of the same population
 *   splits      chronological train / validation / test (60 / 20 / 20 of the trades by entry time); nothing is fitted
 *               on validation or test
 *   decision    an alternative "IMPROVES_OUT_OF_SAMPLE" only when its expectancy (net R per trade) beats the current
 *               filter in BOTH validation and test, each with at least `minTrades` trades. Fewer trades =
 *               INSUFFICIENT_DATA. The study never changes the live filter; an administrator decides.
 *
 * Every context value is read from daily bars CLOSED before the scan (no look-ahead). Unknown context never blocks
 * (the live filter's behaviour) and is counted so a thin result is visible.
 */

export type Direction = 1 | -1 | 0;
export type FilterId = "NONE" | "A_MARKET" | "B_INSTRUMENT" | "C_MARKET_AND_INSTRUMENT" | "D_SECTOR_AND_INSTRUMENT" | "E_RELATIVE_STRENGTH";
export type Split = "TRAIN" | "VALIDATION" | "TEST";

export const FILTERS: Array<{ id: FilterId; label: string }> = [
  { id: "NONE", label: "No direction filter" },
  { id: "A_MARKET", label: "A: NIFTY daily trend (current live filter)" },
  { id: "B_INSTRUMENT", label: "B: instrument's own daily trend" },
  { id: "C_MARKET_AND_INSTRUMENT", label: "C: NIFTY trend AND instrument trend" },
  { id: "D_SECTOR_AND_INSTRUMENT", label: "D: sector trend AND instrument trend" },
  { id: "E_RELATIVE_STRENGTH", label: "E: relative strength (BUY) / weakness (SELL) vs NIFTY, 63 sessions" },
];

export const BASELINE: FilterId = "A_MARKET";
/** Minimum trades in each out-of-sample period (filter and baseline) before a comparison is decided. */
export const FILTER_STUDY_MIN_TRADES = 30;
export const RS_LOOKBACK = 63;
/** Sector trend: >= 60% of the sector's other underlyings trending one way; fewer than 3 known = unknown. */
export const SECTOR_MAJORITY = 0.6;
export const SECTOR_MIN_MEMBERS = 3;

export interface FilterContext {
  market: Direction | null;
  instrument: Direction | null;
  sector: Direction | null;
  /** Instrument 63-session return minus NIFTY's, percentage points. */
  relativeStrength: number | null;
  /** Reversal / mean-reversion families trade against trends by design: exempt from every filter (as live). */
  exempt: boolean;
}

export interface StudyTrade {
  profile: string;
  side: "BUY" | "SELL";
  symbol: string;
  strategyId: string;
  entryTime: number;
  netPnl: number;
  charges: number;
  /** Net R (after slippage and charges). */
  netR: number;
  ctx: FilterContext;
}

const against = (d: Direction | null, side: "BUY" | "SELL") => d !== null && d === (side === "BUY" ? -1 : 1);

/** Whether a setup on `side` passes filter `id` (unknown context passes, as live). */
export function passes(id: FilterId, side: "BUY" | "SELL", ctx: FilterContext): boolean {
  if (ctx.exempt || id === "NONE") return true;
  const market = !against(ctx.market, side);
  const instrument = !against(ctx.instrument, side);
  switch (id) {
    case "A_MARKET": return market;
    case "B_INSTRUMENT": return instrument;
    case "C_MARKET_AND_INSTRUMENT": return market && instrument;
    case "D_SECTOR_AND_INSTRUMENT": return instrument && !against(ctx.sector, side);
    case "E_RELATIVE_STRENGTH": return ctx.relativeStrength === null || (side === "BUY" ? ctx.relativeStrength >= 0 : ctx.relativeStrength <= 0);
  }
}

/**
 * Point-in-time daily context of one instrument: its trend (same EMA21 / EMA50 rule as the NIFTY filter) and its
 * 63-session return, both as of the last daily bar closed at time t.
 */
export interface DailyContext {
  trendAt(t: number): Direction | null;
  returnAt(t: number): number | null;
}

export function dailyContext(daily: Bar[], name: string): DailyContext {
  const series = marketTrendSeries(daily, name);
  const closeTimes = daily.map((b) => barCloseTime(b.time, "day"));
  const index = (t: number) => {
    // Binary search: number of daily bars closed by t.
    let lo = 0, hi = daily.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (closeTimes[mid] <= t) lo = mid + 1; else hi = mid; }
    return lo;
  };
  return {
    trendAt(t) {
      const n = index(t);
      return n > 0 ? ((series[n - 1]?.direction ?? null) as Direction | null) : null;
    },
    returnAt(t) {
      const n = index(t);
      if (n - 1 - RS_LOOKBACK < 0) return null;
      const now = daily[n - 1].close, then = daily[n - 1 - RS_LOOKBACK].close;
      return then > 0 ? ((now - then) / then) * 100 : null;
    },
  };
}

/** Sector direction at t from the sector's OTHER underlyings (majority rule), or null when too few are known. */
export function sectorDirection(members: DailyContext[], t: number): Direction | null {
  const dirs = members.map((m) => m.trendAt(t)).filter((d): d is Direction => d !== null);
  if (dirs.length < SECTOR_MIN_MEMBERS) return null;
  const up = dirs.filter((d) => d === 1).length / dirs.length;
  const down = dirs.filter((d) => d === -1).length / dirs.length;
  return up >= SECTOR_MAJORITY ? 1 : down >= SECTOR_MAJORITY ? -1 : 0;
}

/** Entry-time boundaries: the first 60% of trades are TRAIN, the next 20% VALIDATION, the last 20% TEST. */
export function splitOf(trades: Array<{ entryTime: number }>): (t: number) => Split {
  const times = trades.map((x) => x.entryTime).sort((a, b) => a - b);
  if (!times.length) return () => "TRAIN";
  const at = (q: number) => times[Math.min(times.length - 1, Math.floor(times.length * q))];
  const v = at(0.6), te = at(0.8);
  return (t) => (t >= te ? "TEST" : t >= v ? "VALIDATION" : "TRAIN");
}

export interface SegmentStats { trades: number; netPnl: number; charges: number; profitFactor: number | null; expectancyR: number | null; winRate: number | null }

export function statsOf(trades: StudyTrade[]): SegmentStats {
  const n = trades.length;
  const wins = trades.filter((x) => x.netPnl > 0);
  const gain = wins.reduce((s, x) => s + x.netPnl, 0);
  const loss = -trades.filter((x) => x.netPnl < 0).reduce((s, x) => s + x.netPnl, 0);
  const r2 = (v: number) => Math.round(v * 100) / 100;
  return {
    trades: n, netPnl: r2(trades.reduce((s, x) => s + x.netPnl, 0)), charges: r2(trades.reduce((s, x) => s + x.charges, 0)),
    profitFactor: n === 0 ? null : loss === 0 ? (gain > 0 ? null : 0) : r2(gain / loss),
    expectancyR: n === 0 ? null : Math.round((trades.reduce((s, x) => s + x.netR, 0) / n) * 1000) / 1000,
    winRate: n === 0 ? null : r2(wins.length / n),
  };
}

export type FilterDecision = "BASELINE" | "IMPROVES_OUT_OF_SAMPLE" | "NOT_IMPROVED" | "INSUFFICIENT_DATA";

export interface FilterComparisonRow {
  profile: string;
  side: "BUY" | "SELL";
  filter: FilterId;
  label: string;
  segments: Record<Split | "ALL", SegmentStats>;
  /** Trades of the population this filter removes, and what they did. */
  blocked: SegmentStats;
  /** Trades where some context this filter reads was unknown (they pass). */
  unknownContext: number;
  decision: FilterDecision;
  reason: string;
}

const SPLITS: Split[] = ["TRAIN", "VALIDATION", "TEST"];

function unknownFor(id: FilterId, ctx: FilterContext): boolean {
  if (ctx.exempt) return false;
  switch (id) {
    case "NONE": return false;
    case "A_MARKET": return ctx.market === null;
    case "B_INSTRUMENT": return ctx.instrument === null;
    case "C_MARKET_AND_INSTRUMENT": return ctx.market === null || ctx.instrument === null;
    case "D_SECTOR_AND_INSTRUMENT": return ctx.sector === null || ctx.instrument === null;
    case "E_RELATIVE_STRENGTH": return ctx.relativeStrength === null;
  }
}

/**
 * Every filter on the same population, per profile and side, split chronologically. The time split is per profile
 * (BUY and SELL share it, so they are compared on the same calendar).
 */
export function compareFilters(trades: StudyTrade[], opts: { minTrades: number }): FilterComparisonRow[] {
  const rows: FilterComparisonRow[] = [];
  const profiles = [...new Set(trades.map((x) => x.profile))].sort();
  for (const profile of profiles) {
    const own = trades.filter((x) => x.profile === profile);
    const split = splitOf(own);
    for (const side of ["BUY", "SELL"] as const) {
      const pop = own.filter((x) => x.side === side);
      const bySegment = (list: StudyTrade[]) => {
        const out = { ALL: statsOf(list) } as Record<Split | "ALL", SegmentStats>;
        for (const s of SPLITS) out[s] = statsOf(list.filter((x) => split(x.entryTime) === s));
        return out;
      };
      const baseline = bySegment(pop.filter((x) => passes(BASELINE, side, x.ctx)));
      for (const f of FILTERS) {
        const kept = pop.filter((x) => passes(f.id, side, x.ctx));
        const segments = f.id === BASELINE ? baseline : bySegment(kept);
        let decision: FilterDecision;
        let reason: string;
        if (f.id === BASELINE) { decision = "BASELINE"; reason = "Current live filter - the reference"; }
        else {
          const thin = (["VALIDATION", "TEST"] as const).filter((s) => segments[s].trades < opts.minTrades || baseline[s].trades < opts.minTrades);
          if (thin.length) { decision = "INSUFFICIENT_DATA"; reason = `Fewer than ${opts.minTrades} trades in ${thin.join(" and ").toLowerCase()} (this filter ${thin.map((s) => segments[s].trades).join("/")}, baseline ${thin.map((s) => baseline[s].trades).join("/")})`; }
          else {
            const better = (s: Split) => (segments[s].expectancyR ?? -Infinity) > (baseline[s].expectancyR ?? -Infinity);
            const fmt = (s: Split) => `${s.toLowerCase()} ${segments[s].expectancyR}R vs ${baseline[s].expectancyR}R`;
            if (better("VALIDATION") && better("TEST")) { decision = "IMPROVES_OUT_OF_SAMPLE"; reason = `Higher net expectancy out of sample: ${fmt("VALIDATION")}, ${fmt("TEST")}`; }
            else { decision = "NOT_IMPROVED"; reason = `Not better in both out-of-sample periods: ${fmt("VALIDATION")}, ${fmt("TEST")}`; }
          }
        }
        rows.push({
          profile, side, filter: f.id, label: f.label, segments, blocked: statsOf(pop.filter((x) => !passes(f.id, side, x.ctx))),
          unknownContext: pop.filter((x) => unknownFor(f.id, x.ctx)).length, decision, reason,
        });
      }
    }
  }
  return rows;
}
