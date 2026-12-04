import type { NextFunction, Request, Response } from "express";
import { sendSuccess } from "../utils/api-response.js";
import * as optionChainService from "../services/optionChain.service.js";

export async function getOptionChain(req: Request, res: Response, next: NextFunction) {
  try {
    const { underlyingSymbol, expiry } = req.query as { underlyingSymbol: string; expiry: string };

    const chain = await optionChainService.getOptionChain({ underlyingSymbol, expiry });

    return sendSuccess(res, chain, "Option chain fetched successfully");
  } catch (error) {
    next(error);
    return;
  }
}

export async function getExpiries(req: Request, res: Response, next: NextFunction) {
  try {
    const { underlyingSymbol } = req.query as { underlyingSymbol: string };

    const expiries = await optionChainService.getExpiries(underlyingSymbol);

    return sendSuccess(res, expiries, "Expiries fetched successfully");
  } catch (error) {
    next(error);
    return;
  }
}
