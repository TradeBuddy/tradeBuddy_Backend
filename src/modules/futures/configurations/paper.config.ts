import { z } from "zod";
import { registerEngineConfig } from "../../../models/engineConfig.model.js";

/**
 * Versioned Futures paper-trading settings (spec §27 initial research values). Margin is an ESTIMATE (percent of
 * notional) because no broker margin API is integrated - every margin figure is labelled as an estimate.
 */
export const PAPER_CONFIG_KEY = "futures.paper";

export const paperConfigSchema = z.object({
  defaultCapital: z.number().positive().default(1_000_000),
  /** Estimated SPAN + exposure margin as % of notional, until a broker margin API is integrated. */
  marginPercent: z.object({ INDEX: z.number().positive().max(100), STOCK: z.number().positive().max(100) }).default({ INDEX: 12, STOCK: 20 }),
  riskPerTradePct: z.number().positive().max(10).default(2),
  maximumDailyLossPct: z.number().positive().max(50).default(1),
  /** Circuit breaker: no new trades once this week's (Mon-Sun IST) paper loss reaches this % of capital. */
  maximumWeeklyLossPct: z.number().positive().max(50).default(2.5),
  maximumOpenPositions: z.number().int().positive().default(3),
  maximumLotsPerTrade: z.number().int().positive().default(1),
  maximumMarginUtilisationPct: z.number().positive().max(100).default(50),
  maximumGrossNotionalLeverage: z.number().positive().default(3),
  allowExpiryDayEntry: z.boolean().default(false),
  /** V6 risk controls (only tighten risk). One position per contract underlying by default. */
  maximumPositionsPerInstrument: z.number().int().positive().default(1),
  /** At most this many open positions in one sector on the same side (correlated exposure). */
  maximumPositionsPerSectorDirection: z.number().int().positive().default(1),
  /** The same instrument + side ordered again within this many seconds is rejected as a duplicate. */
  duplicateOrderWindowSeconds: z.number().int().min(0).default(60),
  /** Kill switch: no new entries once equity is this % below the starting capital. */
  maximumDrawdownPct: z.number().positive().max(100).default(10),
  /** Strategy ids ("FUT-13") or strategy + style ("FUT-02:INTRADAY") whose signals may not be paper traded. */
  suspendedStrategies: z.array(z.string().max(40)).default([]),
  /** Intraday positions are squared off at this IST time; one carried past a session is squared off at the first check of the next. */
  intradaySquareOffIst: z.string().regex(/^\d{2}:\d{2}$/).default("15:15"),
  /** Positions not linked to a radar signal have no recorded style - true treats them as Intraday (safe default). */
  squareOffUnlinkedPositions: z.boolean().default(true),
  /** Stops and targets act like orders resting at the broker: a level crossed while the monitor was not running fills at the
   *  level (or at the bar's open when price gapped through it), from the stored one-minute futures candles. */
  restingStopOrders: z.boolean().default(true),
  /** On expiry day, open positions in the expiring contract are closed at this IST time (HH:MM). */
  expirySquareOffIst: z.string().regex(/^\d{2}:\d{2}$/).default("15:20"),
});

export type PaperConfig = z.infer<typeof paperConfigSchema>;

export const paperConfig = registerEngineConfig({
  key: PAPER_CONFIG_KEY,
  description: "Futures paper trading: virtual capital, estimated margin and the paper risk limits",
  schema: paperConfigSchema,
  defaults: paperConfigSchema.parse({}),
});
