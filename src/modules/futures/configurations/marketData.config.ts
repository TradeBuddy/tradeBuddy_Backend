import { z } from "zod";
import { registerEngineConfig } from "../../../models/engineConfig.model.js";

/**
 * Versioned settings for Futures market data (admin -> Futures controls -> Configuration versions).
 * Values here are operational defaults, not tuned research parameters.
 */
export const MARKET_DATA_CONFIG_KEY = "futures.marketData";

export const marketDataConfigSchema = z.object({
  /** How often futures quotes are fetched while the market is open (one REST call per 500 contracts). */
  pollIntervalSeconds: z.number().int().min(5).max(300).default(15),
  /** Which contract months are fetched live. FAR is listed in /contracts either way. */
  contractMonths: z.array(z.enum(["CURRENT", "NEXT", "FAR"])).min(1).default(["CURRENT", "NEXT"]),
  /** Annual dividend yield used in fair value for STOCK futures (fraction). 0 = dividends not modelled. Indices use 0. */
  stockDividendYield: z.number().min(0).max(0.2).default(0),
  /** Spot and futures prices further apart in time than this are not compared (basis = null with a reason). */
  basisAlignmentToleranceSeconds: z.number().int().min(1).max(300).default(20),
  /** Intraday OI observations kept per contract for buildup persistence. */
  oiObservationWindow: z.number().int().min(5).max(500).default(60),
  /** A snapshot older than this many poll intervals is reported as stale. */
  staleAfterPolls: z.number().int().min(1).max(20).default(3),
  /** Consecutive failed polls before the circuit breaker pauses polling, and for how long. */
  circuitBreakerFailures: z.number().int().min(1).max(20).default(3),
  circuitBreakerPauseSeconds: z.number().int().min(10).max(3600).default(300),
  /**
   * Previous-day close/OI comes from Upstox's historical-candle API, which is rate limited and shared with the options
   * candle backfill. So: wait after startup (options backfill first), one request at a time with a gap, and back off
   * on any failure.
   */
  prevDayStartDelaySeconds: z.number().int().min(0).max(3600).default(300),
  prevDayRequestGapMs: z.number().int().min(250).max(10_000).default(1500),
  prevDayBackoffSeconds: z.number().int().min(60).max(7200).default(900),
});

export type MarketDataConfig = z.infer<typeof marketDataConfigSchema>;

export const marketDataConfig = registerEngineConfig({
  key: MARKET_DATA_CONFIG_KEY,
  description: "Futures market data: polling, contract months, fair-value and freshness settings",
  schema: marketDataConfigSchema,
  defaults: marketDataConfigSchema.parse({}),
});
