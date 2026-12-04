import type { NextFunction, Response } from "express";
import { sendSuccess } from "../utils/api-response.js";
import type { AuthenticatedRequest } from "../types/common.types.js";
import * as portfolioService from "../services/portfolio.service.js";

export async function getPositions(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const positions = await portfolioService.getPositions(req.user!.userId);
    return sendSuccess(res, positions, "Positions fetched successfully");
  } catch (error) {
    next(error);
    return;
  }
}

export async function getHoldings(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const holdings = await portfolioService.getHoldings(req.user!.userId);
    return sendSuccess(res, holdings, "Holdings fetched successfully");
  } catch (error) {
    next(error);
    return;
  }
}

export async function getOrders(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const orders = await portfolioService.getOrders(req.user!.userId);
    return sendSuccess(res, orders, "Orders fetched successfully");
  } catch (error) {
    next(error);
    return;
  }
}

export async function getFunds(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const funds = await portfolioService.getFunds(req.user!.userId);
    return sendSuccess(res, funds, "Funds fetched successfully");
  } catch (error) {
    next(error);
    return;
  }
}
