import type { NextFunction, Request, Response } from "express";
import { sendSuccess } from "../utils/api-response.js";
import * as marketEventRepository from "../repositories/marketEvent.repository.js";
import type { CreateMarketEventInput, ListMarketEventsQuery, MarketEventDto } from "../models/marketEvent.model.js";
import type { MarketEvent } from "@prisma/client";

function toDto(event: MarketEvent): MarketEventDto {
  return {
    id: event.id,
    name: event.name,
    category: event.category as MarketEventDto["category"],
    startDate: event.startDate.toISOString(),
    endDate: event.endDate.toISOString(),
    riskLevel: event.riskLevel as MarketEventDto["riskLevel"],
    marketsAffected: event.marketsAffected,
    description: event.description,
  };
}

/** PRD §14/§19: the event calendar - every authenticated user can see what's scheduled and why it matters. */
export async function listUpcoming(req: Request, res: Response, next: NextFunction) {
  try {
    const { days } = req.query as unknown as ListMarketEventsQuery;
    const events = await marketEventRepository.findUpcoming(days);
    return sendSuccess(res, events.map(toDto), "Upcoming market events retrieved successfully");
  } catch (error) {
    next(error);
    return;
  }
}

/** Admin-only manual entry - see scripts/seedMarketEvents.ts for the CLI equivalent. */
export async function createEvent(req: Request, res: Response, next: NextFunction) {
  try {
    const input = req.body as CreateMarketEventInput;
    const event = await marketEventRepository.create(input);
    return sendSuccess(res, toDto(event), "Market event created successfully", 201);
  } catch (error) {
    next(error);
    return;
  }
}
