import axios from "axios";
import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";
import { UpstoxHistoryError } from "./upstox.client.js";
import type { UpstoxCandleTuple } from "./upstox.types.js";

/**
 * Upstox "Expired Instruments" APIs (Upstox Plus only - error UDAPI1149 otherwise). Read-only market data:
 *   GET /v2/expired-instruments/expiries?instrument_key=           expiry dates (docs say ~6 months; on 2026-12-10 it served back to Oct 2024)
 *   GET /v2/expired-instruments/option/contract?instrument_key=&expiry_date=
 *   GET /v2/expired-instruments/future/contract?instrument_key=&expiry_date=
 *   GET /v2/expired-instruments/historical-candle/{expired_key}/{interval}/{to}/{from}   OHLC + volume + OI
 * Errors are UpstoxHistoryError so the shared 429 back-off (candleSync.fetchWithRateLimit) applies.
 */

const http = axios.create({ baseURL: env.upstox.apiBaseUrl, timeout: 30_000 });

/** Upstox's error code when the account has no Upstox Plus subscription. */
export const PLUS_REQUIRED_CODE = "UDAPI1149";

export interface ExpiredContract {
  name?: string;
  segment?: string;
  exchange?: string;
  /** YYYY-MM-DD */
  expiry: string;
  /** Expired key, e.g. NSE_FO|54452|24-04-2025 - only valid on the expired-instruments endpoints. */
  instrument_key: string;
  exchange_token?: string;
  trading_symbol: string;
  tick_size?: number;
  lot_size?: number;
  instrument_type: "CE" | "PE" | "FUT";
  underlying_key?: string;
  underlying_type?: string;
  underlying_symbol?: string;
  strike_price?: number;
  weekly?: boolean;
}

function errorCodeOf(error: unknown): string | null {
  if (!axios.isAxiosError(error)) return null;
  const body = error.response?.data as { errors?: Array<{ errorCode?: string; error_code?: string; message?: string }> } | undefined;
  const first = body?.errors?.[0];
  return first?.errorCode ?? first?.error_code ?? null;
}

function toError(error: unknown, what: string): UpstoxHistoryError {
  const status = axios.isAxiosError(error) ? error.response?.status ?? null : null;
  const code = errorCodeOf(error);
  const header = axios.isAxiosError(error) ? error.response?.headers?.["retry-after"] : undefined;
  const retryAfter = status === 429 && header !== undefined && Number.isFinite(Number(header)) ? Number(header) * 1000 : null;
  return new UpstoxHistoryError(
    code === PLUS_REQUIRED_CODE ? "Upstox Plus is required for expired-instrument data (UDAPI1149)" : `${what} failed${status ? ` (HTTP ${status}${code ? ` ${code}` : ""})` : ""}`,
    status,
    retryAfter,
    code
  );
}

async function get<T>(url: string, accessToken: string, what: string): Promise<T> {
  try {
    const response = await http.get<{ status: string; data: T }>(url, { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" } });
    return response.data.data;
  } catch (error) {
    const wrapped = toError(error, what);
    if (wrapped.reason !== PLUS_REQUIRED_CODE && wrapped.status !== 429) logger.warn({ status: wrapped.status, code: wrapped.reason, url }, `${what} failed`);
    throw wrapped;
  }
}

const enc = encodeURIComponent;

/** Expiry dates (YYYY-MM-DD) Upstox still serves for this underlying - newest Upstox keeps about 6 months. */
export function getExpiries(underlyingKey: string, accessToken: string): Promise<string[]> {
  return get<string[]>(`/expired-instruments/expiries?instrument_key=${enc(underlyingKey)}`, accessToken, "Expired expiries");
}

export function getExpiredOptionContracts(underlyingKey: string, expiry: string, accessToken: string): Promise<ExpiredContract[]> {
  return get<ExpiredContract[]>(`/expired-instruments/option/contract?instrument_key=${enc(underlyingKey)}&expiry_date=${expiry}`, accessToken, "Expired option contracts");
}

export function getExpiredFutureContracts(underlyingKey: string, expiry: string, accessToken: string): Promise<ExpiredContract[]> {
  return get<ExpiredContract[]>(`/expired-instruments/future/contract?instrument_key=${enc(underlyingKey)}&expiry_date=${expiry}`, accessToken, "Expired future contracts");
}

/** 1minute / 3minute / 5minute / 15minute / 30minute / day candles of an expired contract: [ts, o, h, l, c, volume, oi]. */
export async function getExpiredCandles(expiredKey: string, interval: string, toDate: string, fromDate: string, accessToken: string): Promise<UpstoxCandleTuple[]> {
  const data = await get<{ candles?: UpstoxCandleTuple[] }>(`/expired-instruments/historical-candle/${enc(expiredKey)}/${interval}/${toDate}/${fromDate}`, accessToken, "Expired candles");
  return data?.candles ?? [];
}

export function isPlusRequired(error: unknown): boolean {
  return (error as { reason?: unknown })?.reason === PLUS_REQUIRED_CODE;
}
