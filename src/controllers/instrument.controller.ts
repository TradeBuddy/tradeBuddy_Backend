import type { NextFunction, Request, Response } from "express";
import { sendSuccess } from "../utils/api-response.js";
import * as instrumentService from "../services/instrument.service.js";
import { getPeerGroup } from "../services/sector.service.js";
import type { InstrumentType } from "../models/instrument.model.js";

export async function getBySymbol(req: Request, res: Response, next: NextFunction) {
  try {
    const { symbol } = req.params;
    const instrument = await instrumentService.getBySymbol(symbol);

    return sendSuccess(res, instrument, "Instrument fetched successfully");
  } catch (error) {
    next(error);
    return;
  }
}

export async function getPeers(req: Request, res: Response, next: NextFunction) {
  try {
    return sendSuccess(res, getPeerGroup(req.params.symbol), "Peers fetched successfully");
  } catch (error) {
    next(error);
    return;
  }
}

export async function search(req: Request, res: Response, next: NextFunction) {
  try {
    const { symbol, underlyingSymbol, instrumentType } = req.query;

    const instruments = await instrumentService.search({
      symbol: symbol as string | undefined,
      underlyingSymbol: underlyingSymbol as string | undefined,
      instrumentType: instrumentType as InstrumentType | undefined,
    });

    return sendSuccess(res, instruments, "Instruments fetched successfully");
  } catch (error) {
    next(error);
    return;
  }
}
