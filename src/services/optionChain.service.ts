import { env } from "../config/env.js";
import type { Instrument, MarketSnapshot } from "@prisma/client";
import { logger } from "../utils/logger.js";
import { BadRequestError } from "../utils/errors.js";
import { toLots } from "../utils/quantity.js";
import type {
  OptionChainQuery,
  OptionChainResponseDto,
  OptionChainRowDto,
  OptionLegDto,
} from "../models/optionChain.model.js";
import type { MarketTick } from "../models/market.model.js";
import * as optionChainRepository from "../repositories/optionChain.repository.js";
import * as marketService from "./market.service.js";
import { keyForUnderlyingSymbol, registerOptionUnderlying } from "./instrumentRegistry.js";

function toOptionLegDto(instrument: Instrument, tick: MarketTick, source: "LIVE" | "SNAPSHOT"): OptionLegDto {
  const prevClose = tick.prevClose ?? null;

  return {
    instrumentKey: instrument.instrumentKey,
    symbol: instrument.symbol,
    ltp: tick.ltp,
    bid: tick.bid,
    ask: tick.ask,
    bidQty: tick.bidQty,
    askQty: tick.askQty,
    volume: tick.volume,
    // Raw feed OI is in quantity (shares); convert to lots to match Groww/
    // Zerodha/every retail platform's display convention.
    oi: toLots(tick.oi, instrument.lotSize),
    changeInOi: toLots(tick.changeInOi, instrument.lotSize),
    iv: tick.iv,
    delta: tick.delta,
    gamma: tick.gamma,
    theta: tick.theta,
    vega: tick.vega,
    rho: tick.rho,
    dayOpen: tick.dayOpen ?? null,
    dayHigh: tick.dayHigh ?? null,
    dayLow: tick.dayLow ?? null,
    dayClose: tick.dayClose ?? null,
    prevClose,
    ...marketService.computeChange(tick.ltp, prevClose),
    timestamp: tick.capturedAt.toISOString(),
    quoteTimestamp: (tick.quoteAsOf ?? tick.capturedAt).toISOString(),
    oiTimestamp: tick.oi !== null ? (tick.oiAsOf ?? tick.capturedAt).toISOString() : undefined,
    changeInOiSource: tick.changeInOiSource ?? "UNKNOWN",
    lotSize: instrument.lotSize,
    source,
    stale: source === "SNAPSHOT" || marketService.isTickStale(tick, env.market.optionMaxAgeMs),
  };
}

function dbSnapshotToTick(snapshot: MarketSnapshot): MarketTick {
  return {
    instrumentKey: "",
    ltp: Number(snapshot.ltp),
    bid: snapshot.bid ? Number(snapshot.bid) : null,
    ask: snapshot.ask ? Number(snapshot.ask) : null,
    bidQty: snapshot.bidQty,
    askQty: snapshot.askQty,
    volume: snapshot.volume !== null ? Number(snapshot.volume) : null,
    oi: snapshot.oi !== null ? Number(snapshot.oi) : null,
    changeInOi: null,
    changeInOiSource: "UNKNOWN",
    iv: snapshot.iv ? Number(snapshot.iv) : null,
    delta: snapshot.delta ? Number(snapshot.delta) : null,
    gamma: snapshot.gamma ? Number(snapshot.gamma) : null,
    theta: snapshot.theta ? Number(snapshot.theta) : null,
    vega: snapshot.vega ? Number(snapshot.vega) : null,
    rho: snapshot.rho ? Number(snapshot.rho) : null,
    underlyingPrice: snapshot.underlyingPrice ? Number(snapshot.underlyingPrice) : null,
    capturedAt: snapshot.capturedAt,
  };
}

// Contract lists change only with the daily instrument sync, but every radar
// evaluation (all tracked symbols, every few seconds, x2 expiries) asks for
// them - cache them briefly instead of re-querying each time.
const CACHE_TTL_MS = 10 * 60_000;
const expiryCache = new Map<string, { value: Awaited<ReturnType<typeof optionChainRepository.findExpiries>>; at: number }>();
const instrumentCache = new Map<string, { value: Awaited<ReturnType<typeof optionChainRepository.findOptionInstruments>>; at: number }>();

async function cachedInstruments(underlyingSymbol: string, expiryDate: Date) {
  const key = `${underlyingSymbol.toUpperCase()}|${expiryDate.toISOString()}`;
  const hit = instrumentCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  const value = await optionChainRepository.findOptionInstruments(underlyingSymbol, expiryDate);
  instrumentCache.set(key, { value, at: Date.now() });
  return value;
}

/** Test hook / after an instrument resync. */
export function clearOptionChainCaches(): void {
  expiryCache.clear();
  instrumentCache.clear();
}

export async function getOptionChain(query: OptionChainQuery): Promise<OptionChainResponseDto> {
  try {
    const expiryDate = new Date(query.expiry);

    if (Number.isNaN(expiryDate.getTime())) {
      throw new BadRequestError("Invalid expiry date");
    }

    const instruments = await cachedInstruments(query.underlyingSymbol, expiryDate);

    // Subscribes the live feed to this expiry's legs on first request; a
    // brand-new subscription has no tick yet, so the very first call after
    // a new underlying+expiry combo may still show sparse data until the
    // next tick arrives.
    // Only strikes near the money are streamed - far strikes aren't traded and would exhaust the feed's subscription cap.
    const underlyingKey = keyForUnderlyingSymbol(query.underlyingSymbol);
    const spotTick = underlyingKey ? marketService.getCurrentTick(underlyingKey) : undefined;
    const spotNow = spotTick?.ltp ?? null;
    const band = env.market.optionSubscribeBandPercent / 100;
    const nearMoney = spotNow
      ? instruments.filter((instrument) => instrument.strike !== null && Math.abs(Number(instrument.strike) / spotNow - 1) <= band)
      : instruments;
    marketService.ensureSubscribed(nearMoney.map((instrument) => instrument.instrumentKey));
    for (const instrument of instruments) registerOptionUnderlying(instrument.instrumentKey, query.underlyingSymbol);

    // Only fall back to the DB for instruments with no live tick yet - for
    // an actively-subscribed chain that's typically none of them, so this
    // skips a "latest snapshot per instrument" query entirely (same pattern
    // as market.service.ts's getAllTrackedMarketData). That query is a
    // DISTINCT ON over a MarketSnapshot table that grows unbounded (millions
    // of rows within days), so hitting it for every leg on every request -
    // not just the ones actually missing live data - was the dominant cost
    // of building an option chain.
    const missingIds = instruments
      .filter((instrument) => !marketService.getCurrentTick(instrument.instrumentKey))
      .map((instrument) => instrument.id);
    const dbSnapshots = await optionChainRepository.findLatestSnapshotsByInstrumentIds(missingIds);

    const rowsByStrike = new Map<number, OptionChainRowDto>();
    // The underlying's own tick is the spot; an option tick's embedded
    // underlying price is only a fallback when the spot isn't held.
    let underlyingPrice: number | null = spotNow;
    let newestLegAt: Date | null = null;
    let liveLegs = 0;

    for (const instrument of instruments) {
      const strike = instrument.strike ? Number(instrument.strike) : null;

      if (strike === null || !instrument.optionType) {
        continue;
      }

      const liveTick = marketService.getCurrentTick(instrument.instrumentKey);
      const dbSnapshot = dbSnapshots.get(instrument.id);
      const tick = liveTick ?? (dbSnapshot ? dbSnapshotToTick(dbSnapshot) : null);

      if (!tick) {
        continue;
      }

      if (underlyingPrice === null && tick.underlyingPrice !== null) {
        underlyingPrice = tick.underlyingPrice;
      }

      const row = rowsByStrike.get(strike) ?? { strike, call: null, put: null };
      const leg = toOptionLegDto(instrument, tick, liveTick ? "LIVE" : "SNAPSHOT");
      if (!newestLegAt || tick.capturedAt > newestLegAt) newestLegAt = tick.capturedAt;
      if (!leg.stale) liveLegs++;

      if (instrument.optionType === "CE") {
        row.call = leg;
      } else {
        row.put = leg;
      }

      rowsByStrike.set(strike, row);
    }

    const rows = [...rowsByStrike.values()].sort((a, b) => a.strike - b.strike);

    return {
      underlyingSymbol: query.underlyingSymbol,
      expiry: query.expiry,
      underlyingPrice,
      rows,
      asOf: newestLegAt?.toISOString() ?? null,
      stale: !spotTick || marketService.isTickStale(spotTick, env.market.underlyingMaxAgeMs) || liveLegs === 0,
    };
  } catch (error) {
    logger.error({ error, query }, "Failed to build option chain");
    throw error;
  }
}

export async function getExpiries(underlyingSymbol: string): Promise<string[]> {
  try {
    const key = underlyingSymbol.toUpperCase();
    const hit = expiryCache.get(key);
    const expiries = hit && Date.now() - hit.at < CACHE_TTL_MS ? hit.value : await optionChainRepository.findExpiries(underlyingSymbol);
    if (!hit || Date.now() - hit.at >= CACHE_TTL_MS) expiryCache.set(key, { value: expiries, at: Date.now() });
    return expiries.map((expiry) => expiry.toISOString().slice(0, 10));
  } catch (error) {
    logger.error({ error, underlyingSymbol }, "Failed to fetch option expiries");
    throw error;
  }
}
