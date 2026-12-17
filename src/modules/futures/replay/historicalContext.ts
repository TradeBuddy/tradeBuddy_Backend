import { classifyOI, readOIBuildup, thresholdsForStep } from "../calculations/oiBuildup.js";
import { fairValue, fairValueDeviationPct, oiChangePct, priceChangePct } from "../calculations/core.js";
import { OIClassification } from "../types/futures.types.js";
import type { HistoricalFuturesContext } from "../strategies/backtest.js";
import type { Features } from "../strategies/types.js";
import { SECTORS, sectorOf, summarizeSector } from "../../../services/sector.service.js";

/**
 * Point-in-time futures context for historical research scans (pure). Rebuilds, from stored candles only, the fields the
 * live futures quote gives the engine - with the live formulas:
 *   changePct / oiChangePct  futures price and OI at time t vs the previous session's daily close and OI
 *   oiBuildup                classifyOI(changePct, oiChangePct)                    (live: same)
 *   intradayBuildup          readOIBuildup over the session's last N one-minute observations up to t
 *                            (live: polled every 15 s, last 60 polls = 15 minutes -> N = 15 one-minute bars)
 *   fairValueDeviationPct    futures vs spot * e^((r - q) * T)                     (live: same, r = RISK_FREE_RATE)
 *   sector                   static sector peers' move since the session open at t (live prefers correlated peers
 *                            when available - not reproducible point-in-time, so the static map is used)
 * Nothing is filled in: a missing candle gives null / UNAVAILABLE, never an estimate.
 */

export interface CandleOI { time: number; open: number; high: number; low: number; close: number; volume: number | null; oi: number | null }

const IST = 19_800_000;
const istDay = (t: number) => Math.floor((t + IST) / 86_400_000);

/** Index of the last 1-minute bar fully closed at t (bar time = its open), or -1. Bars sorted by time. */
export function lastClosedMinute(bars: CandleOI[], t: number): number {
  let lo = 0, hi = bars.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (bars[m].time + 60_000 <= t) lo = m + 1; else hi = m; }
  return lo - 1;
}

export function futuresContextAt(input: {
  t: number;
  /** The contract's 1-minute candles with OI (sorted). */
  minutes: CandleOI[];
  /** The contract's daily candles with OI (time = session start, sorted). */
  daily: CandleOI[];
  /** Contract expiry instant (ms). */
  expiryAt: number;
  /** Spot price at t (last closed spot minute), or null. */
  spotAt: number | null;
  segment: "INDEX" | "STOCK";
  riskFreeRate: number;
  dividendYield: number;
  observationWindow?: number;
  /** Minutes per observation (1 = one-minute candles; 5 = five-minute candles) - picks the OI-change thresholds. */
  stepMinutes?: number;
  /** A minute older than this (ms) before t = no current futures price -> null context. */
  maxStalenessMs?: number;
  sector: Features["sector"];
}): HistoricalFuturesContext | null {
  const { t, minutes, daily } = input;
  const k = lastClosedMinute(minutes, t);
  if (k < 0 || t - (minutes[k].time + 60_000) > (input.maxStalenessMs ?? 5 * 60_000)) return null;
  const price = minutes[k].close;
  const oi = minutes[k].oi;
  const today = istDay(t);
  let prev: CandleOI | null = null;
  for (let j = daily.length - 1; j >= 0; j--) if (istDay(daily[j].time) < today) { prev = daily[j]; break; }
  const changePct = prev ? priceChangePct(price, prev.close) : null;
  const oiPct = prev && oi !== null && prev.oi !== null ? oiChangePct(oi, prev.oi) : null;
  const n = input.observationWindow ?? 15;
  const obs: Array<{ time: number; price: number; oi: number | null }> = [];
  for (let j = k; j >= 0 && obs.length < n && istDay(minutes[j].time) === today; j--) obs.unshift({ time: minutes[j].time, price: minutes[j].close, oi: minutes[j].oi });
  const intra = readOIBuildup(obs, thresholdsForStep(input.stepMinutes ?? 1));
  const years = (input.expiryAt - t) / (365 * 86_400_000);
  const fair = fairValue(input.spotAt, input.riskFreeRate, input.segment === "STOCK" ? input.dividendYield : 0, years > 0 ? years : null);
  return {
    changePct,
    oiChangePct: oiPct,
    oiBuildup: changePct === null || oiPct === null ? OIClassification.UNAVAILABLE : classifyOI(changePct, oiPct),
    intradayBuildup: { classification: intra.classification, persistence: intra.persistence, confirmed: intra.confirmed },
    fairValueDeviationPct: fairValueDeviationPct(price, fair),
    sector: input.sector,
  };
}

/**
 * Sector read at t from the static sector map: each peer's move from its session open to its last closed minute at t,
 * summarised exactly like the live sector service (median, breadth, UP / DOWN / FLAT; at least 3 peers). Indices and
 * symbols without a sector -> null.
 */
export function sectorReadAt(symbol: string, t: number, peerMinutes: (peer: string) => CandleOI[] | undefined): Features["sector"] {
  const sector = sectorOf(symbol);
  if (!sector) return null;
  const peers = (SECTORS[sector] ?? []).filter((m) => m.toUpperCase() !== symbol.toUpperCase() && !m.includes("NIFTY"));
  const changes: number[] = [];
  for (const peer of peers) {
    const bars = peerMinutes(peer);
    if (!bars?.length) continue;
    const k = lastClosedMinute(bars, t);
    if (k < 0 || t - (bars[k].time + 60_000) > 5 * 60_000) continue;
    let first = k;
    while (first > 0 && istDay(bars[first - 1].time) === istDay(bars[k].time)) first--;
    const open = bars[first].open;
    if (open > 0) changes.push(((bars[k].close - open) / open) * 100);
  }
  const read = summarizeSector(sector, changes);
  return read ? { name: read.sector, direction: read.direction, medianChangePercent: read.medianChangePercent, breadth: read.breadth } : null;
}
