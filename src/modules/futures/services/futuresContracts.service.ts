import { logger } from "../../../utils/logger.js";
import { istDateKey } from "../../../utils/marketHours.js";
import { keyForUnderlyingSymbol } from "../../../services/instrumentRegistry.js";
import { calendarDaysToExpiry } from "../calculations/core.js";
import * as repo from "../repositories/futuresInstrument.repository.js";
import type { ContractMonth, FuturesContractDto, FuturesQuoteDto, FuturesSegment } from "../types/marketData.types.js";
import type { Profile } from "../strategies/types.js";

/**
 * Futures contract universe (spec §7). Discovered from the synced instrument master - expiry, lot size and tick size
 * are never hardcoded. Per underlying, live contracts are ordered by expiry: CURRENT, NEXT, FAR.
 * Expired contracts (expiry before today, IST) are excluded.
 */

const MONTHS: ContractMonth[] = ["CURRENT", "NEXT", "FAR"];
/** NSE F&O expires at the 15:30 IST close = 10:00 UTC on the expiry date. */
const EXPIRY_CLOSE_UTC = "T10:00:00.000Z";

export interface RawFuture {
  instrumentKey: string;
  symbol: string;
  underlyingSymbol: string;
  exchange: string;
  expiry: Date | null;
  lotSize: number | null;
  /** As stored by the instrument master: paise. */
  tickSize: unknown;
}

/** The expiry instant (15:30 IST) of a contract's expiry date. */
export const expiryInstant = (expiry: string): number => Date.parse(`${expiry}${EXPIRY_CLOSE_UTC}`);

/**
 * Pure: classifies raw futures rows into CURRENT / NEXT / FAR per underlying. Rows without an expiry or a positive
 * lot size are dropped (ineligible), as are contracts that expired before today's IST date.
 */
export function classifyContracts(rows: RawFuture[], spot: Map<string, { key: string; segment: FuturesSegment }>, now: number): FuturesContractDto[] {
  const today = istDateKey(new Date(now));
  const byUnderlying = new Map<string, RawFuture[]>();
  for (const row of rows) {
    if (!row.expiry || !Number.isInteger(row.lotSize) || (row.lotSize as number) <= 0) continue;
    const expiry = row.expiry.toISOString().slice(0, 10);
    if (expiry < today) continue;
    const list = byUnderlying.get(row.underlyingSymbol) ?? [];
    list.push(row);
    byUnderlying.set(row.underlyingSymbol, list);
  }
  const out: FuturesContractDto[] = [];
  for (const [underlying, list] of byUnderlying) {
    list.sort((a, b) => a.expiry!.getTime() - b.expiry!.getTime());
    const spotInfo = spot.get(underlying);
    list.slice(0, MONTHS.length).forEach((row, i) => {
      const expiry = row.expiry!.toISOString().slice(0, 10);
      const tickPaise = Number(row.tickSize);
      out.push({
        instrumentKey: row.instrumentKey,
        tradingSymbol: row.symbol,
        underlying,
        segment: spotInfo?.segment ?? "STOCK",
        exchange: row.exchange,
        contractMonth: MONTHS[i],
        expiry,
        calendarDaysToExpiry: calendarDaysToExpiry(now, expiryInstant(expiry)) ?? 0,
        lotSize: row.lotSize as number,
        tickSize: Number.isFinite(tickPaise) && tickPaise > 0 ? tickPaise / 100 : 0,
        spotInstrumentKey: spotInfo?.key ?? null,
      });
    });
  }
  return out;
}

const CACHE_MS = 10 * 60_000;
let cache: { at: number; day: string; contracts: FuturesContractDto[] } | null = null;

export function resetCache(): void {
  cache = null;
}

/**
 * Expiry-aware live contract selection (V2.2 s4): prefers CURRENT unless it is in the rollover/expiry window for the
 * trading style (`INTRADAY` on expiry day when disallowed, `SWING`/`POSITIONAL` with <= 2 trading sessions left) AND
 * `NEXT` passes quote freshness, bid-ask spread, and non-zero volume/OI checks. Never switches to an illiquid NEXT.
 */
export function selectPreferredFuturesContract(
  contracts: FuturesQuoteDto[],
  profile: Profile,
  limits: { maxSpreadPercent: number; allowExpiryDayEntry: boolean; rolloverTradingDays?: number },
  tradingDaysFn: (expiry: string, now: number) => number | null,
  now: number
): FuturesQuoteDto | null {
  if (contracts.length === 0) return null;
  const sorted = [...contracts].sort((a, b) => a.expiry.localeCompare(b.expiry));
  const current = sorted.find((c) => c.contractMonth === "CURRENT") ?? sorted[0];
  const next = sorted.find((c) => c.contractMonth === "NEXT") ?? null;
  if (!next) return current;

  const tdte = tradingDaysFn(current.expiry, now);
  const rolloverBuffer = limits.rolloverTradingDays ?? 2;
  const currentNeedsRoll =
    tdte !== null && (profile === "INTRADAY" ? tdte <= 0 && !limits.allowExpiryDayEntry : tdte <= rolloverBuffer);
  if (!currentNeedsRoll) return current;

  const nextLiquid =
    next.fresh &&
    next.spreadPct !== null &&
    next.spreadPct <= limits.maxSpreadPercent &&
    ((next.volume ?? 0) > 0 || (next.oi ?? 0) > 0);

  return nextLiquid ? next : current;
}

/**
 * V2.3 FUT-01: intended holding period per style, in exchange trading sessions - taken from the LIVE signal tracking
 * windows (futuresSignal.service signalDeadline: INTRADAY = same session, SWING = 14 calendar days ~ 10 sessions,
 * POSITIONAL = 42 calendar days ~ 30 sessions). The live strategies do not roll a position, so the contract must
 * outlive the whole window plus a safety buffer.
 */
export const INTENDED_HOLDING_SESSIONS: Record<Profile, number> = { INTRADAY: 0, SWING: 10, POSITIONAL: 30 };
export const EXPIRY_SAFETY_BUFFER_SESSIONS = 2;

export interface ContractVerdict { contract: FuturesQuoteDto; ok: boolean; reasons: string[]; tradingSessionsToExpiry: number | null; requiredSessions: number }

/**
 * V2.3 FUT-01 / FUT-02: each contract judged on its own - expiry vs the required duration (holding + buffer, on the
 * exchange calendar), quote freshness, bid-ask spread and activity (volume / OI). Margin is checked separately
 * (BRK-MARGIN). Returns the nearest contract that passes, or null with every contract's reasons: no contract is forced.
 */
export function selectContractForHorizon(
  contracts: FuturesQuoteDto[],
  profile: Profile,
  limits: { maxSpreadPercent: number; allowExpiryDayEntry: boolean; bufferSessions?: number; holdingSessions?: number },
  tradingDaysFn: (expiry: string, now: number) => number | null,
  now: number
): { contract: FuturesQuoteDto | null; verdicts: ContractVerdict[]; reason: string | null } {
  const holding = limits.holdingSessions ?? INTENDED_HOLDING_SESSIONS[profile];
  const buffer = profile === "INTRADAY" ? 0 : limits.bufferSessions ?? EXPIRY_SAFETY_BUFFER_SESSIONS;
  const required = holding + buffer;
  const verdicts = [...contracts].sort((a, b) => a.expiry.localeCompare(b.expiry)).map((c): ContractVerdict => {
    const reasons: string[] = [];
    const tdte = tradingDaysFn(c.expiry, now);
    if (tdte === null) reasons.push("trading sessions to expiry unknown");
    else if (profile === "INTRADAY") { if (tdte <= 0 && !limits.allowExpiryDayEntry) reasons.push("expiry day: no new intraday entries"); }
    else if (tdte < required) reasons.push(`${tdte} trading sessions to expiry < ${required} required (${holding} holding + ${buffer} buffer)`);
    if (!c.fresh) reasons.push("quote not fresh");
    if (c.spreadPct === null || !(c.spreadPct <= limits.maxSpreadPercent)) reasons.push(c.spreadPct === null ? "no bid/ask spread" : `spread ${c.spreadPct.toFixed(3)}% > ${limits.maxSpreadPercent}%`);
    if (!((c.volume ?? 0) > 0 || (c.oi ?? 0) > 0)) reasons.push("no volume or open interest");
    return { contract: c, ok: reasons.length === 0, reasons, tradingSessionsToExpiry: tdte, requiredSessions: required };
  });
  const pick = verdicts.find((v) => v.ok) ?? null;
  return {
    contract: pick?.contract ?? null,
    verdicts,
    reason: pick ? null : `No suitable futures contract is available for this trading horizon: ${verdicts.map((v) => `${v.contract.contractMonth} ${v.contract.expiry} - ${v.reasons.join(", ")}`).join("; ") || "no contracts listed"}`,
  };
}

/** Current contract universe, cached for 10 minutes and refreshed at the IST date change. */
export async function listContracts(now = Date.now()): Promise<FuturesContractDto[]> {
  const day = istDateKey(new Date(now));
  if (cache && cache.day === day && now - cache.at < CACHE_MS) return cache.contracts;
  const rows = (await repo.findActiveFutures(new Date(`${day}T00:00:00.000Z`))).filter((r): r is typeof r & { underlyingSymbol: string } => !!r.underlyingSymbol);
  const underlyings = [...new Set(rows.map((r) => r.underlyingSymbol))];
  const spotRows = await repo.findSpotInstruments(underlyings);
  const spot = new Map<string, { key: string; segment: FuturesSegment }>();
  for (const row of spotRows) {
    // The live registry's key wins (it's what the shared feed subscribes); the instrument row is the fallback.
    spot.set(row.symbol, { key: keyForUnderlyingSymbol(row.symbol) ?? row.instrumentKey, segment: row.instrumentType === "INDEX" ? "INDEX" : "STOCK" });
  }
  const contracts = classifyContracts(rows as RawFuture[], spot, now);
  cache = { at: now, day, contracts };
  logger.debug({ contracts: contracts.length, underlyings: underlyings.length }, "Futures contract universe refreshed");
  return contracts;
}
