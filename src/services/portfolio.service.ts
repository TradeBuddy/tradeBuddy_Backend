import { logger } from "../utils/logger.js";
import type { FundsDto, HoldingDto, OrderDto, PositionDto } from "../models/portfolio.model.js";
import * as upstoxService from "../integrations/upstox/upstox.service.js";
import * as portfolioRepository from "../repositories/portfolio.repository.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import * as connectionService from "./connection.service.js";

async function cachePositions(userId: string, positions: PositionDto[]): Promise<void> {
  try {
    const instruments = await instrumentRepository.findByInstrumentKeys(
      positions.map((position) => position.instrumentKey)
    );

    const instrumentIdByKey = new Map(
      instruments.map((instrument) => [instrument.instrumentKey, instrument.id])
    );

    const syncable = positions
      .filter((position) => instrumentIdByKey.has(position.instrumentKey))
      .map((position) => ({
        userId,
        instrumentId: instrumentIdByKey.get(position.instrumentKey) as string,
        side: position.side,
        quantity: position.quantity,
        avgPrice: position.avgPrice,
        ltp: position.ltp,
        pnl: position.pnl,
        product: position.product,
      }));

    await portfolioRepository.syncPositions(userId, syncable);
  } catch (error) {
    logger.warn({ error, userId }, "Failed to cache positions locally");
  }
}

export async function getPositions(userId: string): Promise<PositionDto[]> {
  try {
    const accessToken = await connectionService.getAccessToken(userId);
    const positions = await upstoxService.fetchPositions(accessToken);

    await cachePositions(userId, positions);

    return positions;
  } catch (error) {
    logger.error({ error, userId }, "Failed to fetch positions");
    throw error;
  }
}

export async function getHoldings(userId: string): Promise<HoldingDto[]> {
  const accessToken = await connectionService.getAccessToken(userId);
  return upstoxService.fetchHoldings(accessToken);
}

export async function getOrders(userId: string): Promise<OrderDto[]> {
  const accessToken = await connectionService.getAccessToken(userId);
  return upstoxService.fetchOrders(accessToken);
}

export async function getFunds(userId: string): Promise<FundsDto> {
  const accessToken = await connectionService.getAccessToken(userId);
  return upstoxService.fetchFunds(accessToken);
}
