import axios from "axios";
import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";
import { ExternalServiceError, UnauthorizedError } from "../../utils/errors.js";
import type {
  UpstoxAccessTokenRequestResponse,
  UpstoxFullQuoteResponse,
  UpstoxFundsResponse,
  UpstoxHistoricalCandleResponse,
  UpstoxHoldingsResponse,
  UpstoxOrdersResponse,
  UpstoxPositionsResponse,
  UpstoxTokenResponse,
  UpstoxWsAuthorizeResponse,
} from "./upstox.types.js";

/**
 * Thin HTTP wrapper around the Upstox REST API. Contains no business logic -
 * only request/response plumbing. `upstox.service.ts` builds behavior on top.
 */
const http = axios.create({
  baseURL: env.upstox.apiBaseUrl,
  timeout: 10_000,
});

function authHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };
}

/** The Upstox API app a request is made as - the user's own, or the server's default (upstoxApp.service.ts). */
export interface UpstoxAppAuth {
  clientId: string;
  clientSecret: string;
}

/** Upstox's own reason from an error response (e.g. "Invalid Credentials"), when it sent one. */
function upstoxReason(error: unknown): string | null {
  if (!axios.isAxiosError(error)) return null;
  const data = error.response?.data as { errors?: Array<{ message?: string }>; message?: string } | undefined;
  const message = data?.errors?.[0]?.message ?? data?.message;
  return typeof message === "string" && message.trim() ? message.trim().slice(0, 200) : null;
}

/**
 * A historical-candle request Upstox (or its Cloudflare edge) refused. `status` 429 = rate limited: wait `retryAfterMs`
 * (from Retry-After) and retry - the request was fine. 401/403 = the session; 400 = the request itself (e.g. a date
 * range the API won't serve for that interval) - retrying won't help.
 */
export class UpstoxHistoryError extends ExternalServiceError {
  constructor(message: string, readonly status: number | null, readonly retryAfterMs: number | null, readonly reason: string | null) {
    super(message);
  }
}

function retryAfterMs(error: unknown): number | null {
  if (!axios.isAxiosError(error)) return null;
  const header = error.response?.headers?.["retry-after"];
  const seconds = Number(Array.isArray(header) ? header[0] : header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
}

export function buildLoginUrl(state: string, app: Pick<UpstoxAppAuth, "clientId">): string {
  const params = new URLSearchParams({
    client_id: app.clientId,
    redirect_uri: env.upstox.redirectUri,
    response_type: "code",
    state,
  });

  return `${env.upstox.apiBaseUrl}/login/authorization/dialog?${params.toString()}`;
}

export async function exchangeAuthorizationCode(code: string, app: UpstoxAppAuth): Promise<UpstoxTokenResponse> {
  try {
    const response = await http.post<UpstoxTokenResponse>(
      "/login/authorization/token",
      new URLSearchParams({
        code,
        client_id: app.clientId,
        client_secret: app.clientSecret,
        redirect_uri: env.upstox.redirectUri,
        grant_type: "authorization_code",
      }),
      { headers: { "Content-Type": "application/x-www-form-urlencoded" } }
    );

    return response.data;
  } catch (error) {
    const reason = upstoxReason(error);
    logger.error({ error, clientId: app.clientId, reason }, "Upstox token exchange failed");
    throw new ExternalServiceError(`Failed to exchange authorization code with Upstox${reason ? `: ${reason}` : ""}`);
  }
}

/**
 * `POST /v3/login/auth/token/request/{client_id}` - the Access Token
 * Request flow's initiating call (distinct from the OAuth exchange above).
 * A v3 endpoint, so this builds its own full URL rather than using the
 * shared `http` instance's v2 baseURL - same approach as
 * getHistoricalCandles below. Verified against Upstox's own published
 * example: JSON body, not form-urlencoded like the OAuth exchange.
 */
export async function requestAccessToken(app: UpstoxAppAuth): Promise<UpstoxAccessTokenRequestResponse> {
  try {
    const url = `${env.upstox.v3ApiBaseUrl}/login/auth/token/request/${encodeURIComponent(app.clientId)}`;
    const response = await http.post<UpstoxAccessTokenRequestResponse>(
      url,
      { client_secret: app.clientSecret },
      { headers: { "Content-Type": "application/json", Accept: "application/json" } }
    );

    return response.data;
  } catch (error) {
    // Upstox's docs don't specify what a repeated/already-pending request
    // returns (see connection.service.ts's runScheduledTokenRequests for
    // how the caller avoids ever sending one) - whatever comes back is
    // logged and surfaced as a normal ExternalServiceError rather than
    // assumed to mean something specific.
    const reason = upstoxReason(error);
    logger.error({ error, clientId: app.clientId, reason }, "Upstox access token request failed");
    throw new ExternalServiceError(`Failed to request Upstox access token${reason ? `: ${reason}` : ""}`);
  }
}

export async function getFullQuote(
  instrumentKeys: string[],
  accessToken: string
): Promise<UpstoxFullQuoteResponse> {
  if (instrumentKeys.length === 0) return { status: "success", data: {} };
  try {
    const merged: Record<string, UpstoxFullQuoteResponse["data"][string]> = {};
    for (let i = 0; i < instrumentKeys.length; i += 500) {
      const response = await http.get<UpstoxFullQuoteResponse>("/market-quote/quotes", {
        params: { instrument_key: instrumentKeys.slice(i, i + 500).join(",") },
        headers: authHeaders(accessToken),
      });
      Object.assign(merged, response.data?.data ?? {});
    }
    return { status: "success", data: merged };
  } catch (error) {
    logger.error({ error, instrumentKeysCount: instrumentKeys.length }, "Upstox quote fetch failed");
    throw new ExternalServiceError("Failed to fetch market quotes from Upstox");
  }
}

export async function getPositions(accessToken: string): Promise<UpstoxPositionsResponse> {
  try {
    const response = await http.get<UpstoxPositionsResponse>("/portfolio/short-term-positions", {
      headers: authHeaders(accessToken),
    });

    return response.data;
  } catch (error) {
    logger.error({ error }, "Upstox positions fetch failed");
    throw new ExternalServiceError("Failed to fetch positions from Upstox");
  }
}

/** The exchanges' holiday and special-session list (current year) - feeds the exchange calendar. */
export async function getMarketHolidays(accessToken: string): Promise<unknown> {
  try {
    const response = await http.get("/market/holidays", { headers: authHeaders(accessToken) });
    return response.data;
  } catch (error) {
    logger.error({ error }, "Upstox market holidays fetch failed");
    throw new ExternalServiceError("Failed to fetch market holidays from Upstox");
  }
}

export async function getHoldings(accessToken: string): Promise<UpstoxHoldingsResponse> {
  try {
    const response = await http.get<UpstoxHoldingsResponse>("/portfolio/long-term-holdings", {
      headers: authHeaders(accessToken),
    });

    return response.data;
  } catch (error) {
    logger.error({ error }, "Upstox holdings fetch failed");
    throw new ExternalServiceError("Failed to fetch holdings from Upstox");
  }
}

export async function getOrders(accessToken: string): Promise<UpstoxOrdersResponse> {
  try {
    const response = await http.get<UpstoxOrdersResponse>("/order/retrieve-all", {
      headers: authHeaders(accessToken),
    });

    return response.data;
  } catch (error) {
    logger.error({ error }, "Upstox orders fetch failed");
    throw new ExternalServiceError("Failed to fetch orders from Upstox");
  }
}

export async function getFunds(accessToken: string): Promise<UpstoxFundsResponse> {
  try {
    const response = await http.get<UpstoxFundsResponse>("/user/get-funds-and-margin", {
      headers: authHeaders(accessToken),
    });

    return response.data;
  } catch (error) {
    logger.error({ error }, "Upstox funds fetch failed");
    throw new ExternalServiceError("Failed to fetch funds from Upstox");
  }
}

/** `toDate`/`fromDate` are "YYYY-MM-DD" - Upstox's V3 historical-candle API is date-only. */
export async function getHistoricalCandles(
  instrumentKey: string,
  unit: string,
  interval: string,
  toDate: string,
  fromDate: string,
  accessToken: string
): Promise<UpstoxHistoricalCandleResponse> {
  try {
    const url = `${env.upstox.v3ApiBaseUrl}/historical-candle/${encodeURIComponent(instrumentKey)}/${unit}/${interval}/${toDate}/${fromDate}`;
    const response = await http.get<UpstoxHistoricalCandleResponse>(url, {
      headers: authHeaders(accessToken),
    });

    return response.data;
  } catch (error) {
    const status = axios.isAxiosError(error) ? error.response?.status ?? null : null;
    const reason = upstoxReason(error);
    logger.error({ status, reason, instrumentKey, unit, interval, toDate, fromDate }, "Upstox historical candle fetch failed");
    throw new UpstoxHistoryError(
      status === 429 ? "Upstox rate limit - retry later" : `Failed to fetch historical candles from Upstox${reason ? `: ${reason}` : ""}`,
      status,
      status === 429 ? retryAfterMs(error) : null,
      reason
    );
  }
}

/** Today's still-forming candle(s) - the historical endpoint above only returns completed candles up to the last close. */
export async function getIntradayCandles(
  instrumentKey: string,
  unit: string,
  interval: string,
  accessToken: string
): Promise<UpstoxHistoricalCandleResponse> {
  try {
    const url = `${env.upstox.v3ApiBaseUrl}/historical-candle/intraday/${encodeURIComponent(instrumentKey)}/${unit}/${interval}`;
    const response = await http.get<UpstoxHistoricalCandleResponse>(url, {
      headers: authHeaders(accessToken),
    });

    return response.data;
  } catch (error) {
    const status = axios.isAxiosError(error) ? error.response?.status ?? null : null;
    const reason = upstoxReason(error);
    logger.error({ status, reason, instrumentKey, unit, interval }, "Upstox intraday candle fetch failed");
    throw new UpstoxHistoryError(
      status === 429 ? "Upstox rate limit - retry later" : "Failed to fetch intraday candles from Upstox",
      status,
      status === 429 ? retryAfterMs(error) : null,
      reason
    );
  }
}

export interface UpstoxMarginInstrument {
  instrument_key: string;
  quantity: number;
  transaction_type: "BUY" | "SELL";
  product: "D" | "I";
  price?: number;
}

export interface UpstoxMarginResponse {
  status: string;
  data?: {
    required_margin?: number;
    final_margin?: number;
    charges?: { total?: number };
    margins?: Array<{ equity_margin?: number; span_margin?: number; exposure_margin?: number; total_margin?: number }>;
  };
}

/** Fetches actual broker margin requirements from Upstox `/charges/margin`. */
export async function postChargeMargin(
  instruments: UpstoxMarginInstrument[],
  accessToken: string
): Promise<UpstoxMarginResponse> {
  try {
    const response = await http.post<UpstoxMarginResponse>(
      "/charges/margin",
      { instruments },
      { headers: authHeaders(accessToken) }
    );
    return response.data;
  } catch (error) {
    logger.error({ error, count: instruments.length }, "Upstox margin calculation failed");
    throw new ExternalServiceError("Failed to calculate margin from Upstox");
  }
}

export async function authorizeMarketFeed(accessToken: string): Promise<UpstoxWsAuthorizeResponse> {
  try {
    const response = await http.get<UpstoxWsAuthorizeResponse>(env.upstox.wsFeedAuthorizeUrl, {
      headers: authHeaders(accessToken),
    });

    return response.data;
  } catch (error) {
    logger.error({ error }, "Upstox market feed authorization failed");

    // Upstox access tokens expire daily - a 401/403 here means this token is
    // dead, not that the request should be retried. The caller (the
    // websocket layer) uses this to stop hammering Upstox with a token that
    // will never succeed, and to flag the connection as needing re-auth.
    if (axios.isAxiosError(error) && (error.response?.status === 401 || error.response?.status === 403)) {
      throw new UnauthorizedError("Upstox access token is invalid or expired");
    }

    throw new ExternalServiceError("Failed to authorize Upstox market data feed");
  }
}
