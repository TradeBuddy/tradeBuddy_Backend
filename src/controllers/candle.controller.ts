import type { NextFunction, Request, Response } from "express";
import { sendSuccess } from "../utils/api-response.js";
import * as candleService from "../services/candle.service.js";

export async function getCandles(req: Request, res: Response, next: NextFunction) {
  try {
    const { instrument_key, interval, days } = req.query as {
      instrument_key: string;
      interval: string;
      days?: string;
    };

    const data = await candleService.getCandles({
      instrumentKey: instrument_key,
      interval,
      days: days !== undefined ? Number(days) : undefined,
    });

    return sendSuccess(res, data, "Candle data fetched successfully");
  } catch (error) {
    next(error);
    return;
  }
}
