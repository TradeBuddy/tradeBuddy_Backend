import { logger } from "../../../utils/logger.js";
import { istDateKey } from "../../../utils/marketHours.js";
import { keyForUnderlyingSymbol } from "../../../services/instrumentRegistry.js";
import { calendarDaysToExpiry } from "../calculations/core.js";
import * as repo from "../repositories/futuresInstrument.repository.js";
import type { ContractMonth, FuturesContractDto, FuturesSegment } from "../types/marketData.types.js";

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
