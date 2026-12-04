import type { Instrument } from "@prisma/client";
import { logger } from "../utils/logger.js";
import { NotFoundError } from "../utils/errors.js";
import type { InstrumentDto, InstrumentSearchQuery } from "../models/instrument.model.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";

function toInstrumentDto(instrument: Instrument): InstrumentDto {
  return {
    id: instrument.id,
    instrumentKey: instrument.instrumentKey,
    symbol: instrument.symbol,
    name: instrument.name,
    exchange: instrument.exchange,
    instrumentType: instrument.instrumentType,
    underlyingSymbol: instrument.underlyingSymbol,
    expiry: instrument.expiry ? instrument.expiry.toISOString() : null,
    strike: instrument.strike ? Number(instrument.strike) : null,
    optionType: instrument.optionType,
    lotSize: instrument.lotSize,
    tickSize: Number(instrument.tickSize),
  };
}

export async function getBySymbol(symbol: string): Promise<InstrumentDto> {
  try {
    const instrument = await instrumentRepository.findBySymbol(symbol);

    if (!instrument) {
      throw new NotFoundError(`Instrument '${symbol}' not found`);
    }

    return toInstrumentDto(instrument);
  } catch (error) {
    logger.error({ error, symbol }, "Failed to fetch instrument");
    throw error;
  }
}

export async function search(query: InstrumentSearchQuery): Promise<InstrumentDto[]> {
  try {
    const instruments = await instrumentRepository.search(query);
    return instruments.map(toInstrumentDto);
  } catch (error) {
    logger.error({ error, query }, "Failed to search instruments");
    throw error;
  }
}
