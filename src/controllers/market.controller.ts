import type { NextFunction, Request, Response } from "express";
import { sendSuccess } from "../utils/api-response.js";
import * as marketService from "../services/market.service.js";

export async function getMarketData(req: Request, res: Response, next: NextFunction) {
  try {
    const { symbol } = req.params;
    const data = await marketService.getMarketData(symbol);

    return sendSuccess(res, data, "Market data fetched successfully");
  } catch (error) {
    next(error);
    return;
  }
}

export async function getAllMarketData(_req: Request, res: Response, next: NextFunction) {
  try {
    const data = await marketService.getAllTrackedMarketData();

    return sendSuccess(res, data, "Market data fetched successfully");
  } catch (error) {
    next(error);
    return;
  }
}

export async function getDashboardMarketData(_req: Request, res: Response, next: NextFunction) {
  try {
    const data = await marketService.getDashboardMarketData();

    return sendSuccess(res, data, "Dashboard market data fetched successfully");
  } catch (error) {
    next(error);
    return;
  }
}
