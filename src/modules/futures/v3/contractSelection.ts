import type { ContractMonth, FuturesContractDto } from "../types/marketData.types.js";
import type { Profile } from "../strategies/types.js";
import type { CandleOI } from "./types_internal.js";

export type { CandleOI };

const IST_OFFSET_MS = 19_800_000;
const DAY_MS = 86_400_000;

function istDate(t: number): string {
  return new Date(t + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export interface ContractCandidateData {
  meta: FuturesContractDto;
  instrumentId: string;
  minuteBars: CandleOI[];
  dailyBars: CandleOI[];
}

export interface ContractSelectionResult {
  status: "SELECTED" | "INSUFFICIENT_DATA";
  selected: ContractCandidateData | null;
  selectedMonth: ContractMonth | null;
  reason: string;
  daysToExpiry: number | null;
  volumeAtSignal: number | null;
  oiAtSignal: number | null;
  spreadPctEstimate: number | null;
  evaluatedContracts: Array<{
    tradingSymbol: string;
    month: ContractMonth;
    expiry: string;
    availableAtSignal: boolean;
    volume: number | null;
    oi: number | null;
    daysToExpiry: number;
    note: string;
  }>;
}

function lastClosedAt(bars: CandleOI[], t: number, barDurationMs: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].time + barDurationMs <= t) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function calendarDaysBetween(fromDate: string, toDate: string): number {
  return Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / DAY_MS);
}

/**
 * Point-in-time contract selection engine (V3 §5).
 * Evaluates near (CURRENT), next (NEXT), and far (FAR) contracts strictly using data
 * available at signal time `t` — never retrospectively choosing the most profitable contract.
 */
export function selectContractAtTime(
  candidates: ContractCandidateData[],
  t: number,
  profile: Profile,
  assumedSpreadPct: number,
  rolloverBufferDays = 2
): ContractSelectionResult {
  const signalDate = istDate(t);
  const monthOrder: Record<ContractMonth, number> = { CURRENT: 0, NEXT: 1, FAR: 2 };
  const sorted = [...candidates].sort((a, b) => monthOrder[a.meta.contractMonth] - monthOrder[b.meta.contractMonth]);

  const evaluated: ContractSelectionResult["evaluatedContracts"] = [];
  const eligible: Array<{
    cand: ContractCandidateData;
    dte: number;
    vol: number;
    oi: number;
    freshMs: number;
  }> = [];

  for (const cand of sorted) {
    const dte = calendarDaysBetween(signalDate, cand.meta.expiry);
    if (dte < 0) {
      evaluated.push({
        tradingSymbol: cand.meta.tradingSymbol,
        month: cand.meta.contractMonth,
        expiry: cand.meta.expiry,
        availableAtSignal: false,
        volume: null,
        oi: null,
        daysToExpiry: dte,
        note: "Already expired at signal time",
      });
      continue;
    }

    const idx = lastClosedAt(cand.minuteBars, t, 60_000);
    const bar = idx >= 0 ? cand.minuteBars[idx] : null;
    const freshMs = bar ? t - (bar.time + 60_000) : Infinity;
    const availableAtSignal = bar !== null && freshMs <= 30 * 60_000;

    if (!availableAtSignal || !bar) {
      evaluated.push({
        tradingSymbol: cand.meta.tradingSymbol,
        month: cand.meta.contractMonth,
        expiry: cand.meta.expiry,
        availableAtSignal: false,
        volume: null,
        oi: null,
        daysToExpiry: dte,
        note: bar ? `Stale contract feed (${Math.round(freshMs / 60_000)}m old)` : "No contract candles at signal time",
      });
      continue;
    }

    // Look at recent 15-min rolling volume & OI for liquidity verification
    let recentVol = 0;
    for (let j = Math.max(0, idx - 14); j <= idx; j++) recentVol += cand.minuteBars[j].volume;
    const oi = bar.oi ?? 0;

    const inRolloverWindow =
      (profile === "INTRADAY" && dte === 0) ||
      (profile !== "INTRADAY" && dte <= rolloverBufferDays);

    evaluated.push({
      tradingSymbol: cand.meta.tradingSymbol,
      month: cand.meta.contractMonth,
      expiry: cand.meta.expiry,
      availableAtSignal: true,
      volume: recentVol,
      oi,
      daysToExpiry: dte,
      note: inRolloverWindow ? `In rollover window (${dte}d to expiry)` : "Liquid & available",
    });

    eligible.push({ cand, dte, vol: recentVol, oi, freshMs });
  }

  if (eligible.length === 0) {
    return {
      status: "INSUFFICIENT_DATA",
      selected: null,
      selectedMonth: null,
      reason: "No futures contract has fresh candle data at signal time",
      daysToExpiry: null,
      volumeAtSignal: null,
      oiAtSignal: null,
      spreadPctEstimate: null,
      evaluatedContracts: evaluated,
    };
  }

  // Prefer the nearest non-rollover contract with positive volume/OI; fall back to next-month on rollover
  const nonRollover = eligible.filter((e) =>
    profile === "INTRADAY" ? e.dte > 0 : e.dte > rolloverBufferDays
  );
  const pool = nonRollover.length > 0 ? nonRollover : eligible;

  // Among the pool, prefer CURRENT if liquid, else pick highest liquidity (OI + volume)
  const chosen =
    pool.find((e) => e.cand.meta.contractMonth === "CURRENT" && (e.vol > 0 || e.oi > 0)) ??
    pool.sort((a, b) => b.oi + b.vol - (a.oi + a.vol))[0];

  const spreadEst = chosen.vol > 0 ? assumedSpreadPct : assumedSpreadPct * 2;
  const rolled = chosen.cand.meta.contractMonth !== "CURRENT";

  return {
    status: "SELECTED",
    selected: chosen.cand,
    selectedMonth: chosen.cand.meta.contractMonth,
    reason: rolled
      ? `Rolled to ${chosen.cand.meta.contractMonth} (${chosen.cand.meta.tradingSymbol}, ${chosen.dte}d to expiry)`
      : `Selected ${chosen.cand.meta.contractMonth} (${chosen.cand.meta.tradingSymbol}, ${chosen.dte}d to expiry)`,
    daysToExpiry: chosen.dte,
    volumeAtSignal: chosen.vol,
    oiAtSignal: chosen.oi,
    spreadPctEstimate: spreadEst,
    evaluatedContracts: evaluated,
  };
}
