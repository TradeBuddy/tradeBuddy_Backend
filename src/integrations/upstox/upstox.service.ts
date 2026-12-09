import { logger } from "../../utils/logger.js";
import type { HoldingDto, OrderDto, PositionDto, FundsDto } from "../../models/portfolio.model.js";
import type { MarketTick } from "../../models/market.model.js";
import * as upstoxClient from "./upstox.client.js";
import type { UpstoxAppAuth } from "./upstox.client.js";
import {
  mapFundsToDto,
  mapHoldingToDto,
  mapOrderToDto,
  mapPositionToDto,
  mapQuoteToTick,
} from "./upstox.mapper.js";

export interface UpstoxTokenExchangeResult {
  accessToken: string;
  expiresInSeconds: number | null;
  /** Upstox's UCC, when the token response includes it - null otherwise (never guessed). */
  upstoxUserId: string | null;
}

/**
 * Provider-specific operations for Upstox. Maps raw Upstox responses into
 * TradeBuddy's internal models so the rest of the app never sees Upstox
 * field names.
 */
export function buildLoginUrl(state: string, app: Pick<UpstoxAppAuth, "clientId">): string {
  return upstoxClient.buildLoginUrl(state, app);
}

export async function exchangeAuthorizationCode(code: string, app: UpstoxAppAuth): Promise<UpstoxTokenExchangeResult> {
  const tokenResponse = await upstoxClient.exchangeAuthorizationCode(code, app);

  return {
    accessToken: tokenResponse.access_token,
    expiresInSeconds: tokenResponse.expires_in ?? null,
    upstoxUserId: tokenResponse.user_id ?? null,
  };
}

/** Thin pass-through to the Access Token Request initiating call - see upstoxClient.requestAccessToken for the actual HTTP details. */
export async function requestAccessToken(app: UpstoxAppAuth): Promise<void> {
  await upstoxClient.requestAccessToken(app);
}

export async function fetchQuotes(
  instrumentKeys: string[],
  accessToken: string
): Promise<MarketTick[]> {
  if (instrumentKeys.length === 0) {
    return [];
  }

  try {
    const response = await upstoxClient.getFullQuote(instrumentKeys, accessToken);

    return Object.entries(response.data).map(([instrumentKey, quote]) =>
      mapQuoteToTick(instrumentKey, quote)
    );
  } catch (error) {
    logger.error({ error, instrumentKeys }, "Failed to fetch and map Upstox quotes");
    throw error;
  }
}

export async function fetchPositions(accessToken: string): Promise<PositionDto[]> {
  const response = await upstoxClient.getPositions(accessToken);
  return response.data.map(mapPositionToDto);
}

export async function fetchHoldings(accessToken: string): Promise<HoldingDto[]> {
  const response = await upstoxClient.getHoldings(accessToken);
  return response.data.map(mapHoldingToDto);
}

export async function fetchOrders(accessToken: string): Promise<OrderDto[]> {
  const response = await upstoxClient.getOrders(accessToken);
  return response.data.map(mapOrderToDto);
}

export async function fetchFunds(accessToken: string): Promise<FundsDto> {
  const response = await upstoxClient.getFunds(accessToken);
  return mapFundsToDto(response);
}

export async function fetchMargin(
  instruments: upstoxClient.UpstoxMarginInstrument[],
  accessToken: string
): Promise<upstoxClient.UpstoxMarginResponse> {
  return upstoxClient.postChargeMargin(instruments, accessToken);
}

export async function authorizeMarketFeed(accessToken: string): Promise<string> {
  const response = await upstoxClient.authorizeMarketFeed(accessToken);
  return response.data.authorized_redirect_uri;
}
