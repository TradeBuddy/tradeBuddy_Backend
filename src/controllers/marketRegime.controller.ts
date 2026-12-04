import type { NextFunction, Request, Response } from "express";
import { sendSuccess } from "../utils/api-response.js";
import * as marketRegimeService from "../services/marketRegime.service.js";

export async function getMarketRegime(req: Request, res: Response, next: NextFunction) {
  try {
    const { symbol } = req.params;
    const regime = await marketRegimeService.getMarketRegime(symbol);

    return sendSuccess(res, regime, "Market regime computed successfully");
  } catch (error) {
    next(error);
    return;
  }
}
