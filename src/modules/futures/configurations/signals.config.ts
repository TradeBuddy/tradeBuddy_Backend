import { z } from "zod";
import { registerEngineConfig } from "../../../models/engineConfig.model.js";

/** Intraday square-off (IST): 15 minutes before the 15:30 close, shared by signals, paper positions and the exit advisor. */
export const INTRADAY_EXIT_IST = "15:15";
/** A new intraday signal needs at least this long before its own square-off. */
export const MIN_INTRADAY_HOLD_MINUTES = 15;

/**
 * Versioned Futures signal settings: issuance (sessions, dedupe cooldowns, entry validity), the execution model and
 * exit policy stored with every new signal, and the evaluation job. Charges come from the radar config's versioned
 * charge rates (its config version is the cost version recorded with each signal).
 */
export const SIGNALS_CONFIG_KEY = "futures.signals";

const exitPolicy = z.discriminatedUnion("kind", [
  z.object({ kind: z.enum(["FULL_T1", "FULL_T2", "FULL_T3"]), version: z.string() }),
  z.object({ kind: z.literal("PARTIAL"), weights: z.tuple([z.number().min(0), z.number().min(0), z.number().min(0)]), moveStopToEntryAfterT1: z.boolean(), version: z.string() }),
  z.object({ kind: z.literal("BREAKEVEN"), target: z.union([z.literal(1), z.literal(2), z.literal(3)]), version: z.string() }),
  z.object({ kind: z.literal("TRAILING"), trailR: z.number().positive(), version: z.string() }),
  z.object({ kind: z.literal("TIME"), version: z.string() }),
]);

export const signalsConfigSchema = z.object({
  /** New signals are issued only while the exchange session is open (NSE calendar, holidays excluded). */
  issueOnlyInSession: z.boolean().default(true),
  /** Track RESEARCH setups (every live check passed, strategy not validated) as automatic forward paper trades. */
  trackResearch: z.boolean().default(true),
  /** IST "HH:MM": no new INTRADAY entries after this (they'd have no room before the 15:30 close). */
  intradayIssueCutoff: z.string().regex(/^\d{2}:\d{2}$/).default("15:00"),
  /**
   * IST "HH:MM": INTRADAY signals are closed (evaluation deadline) at this time, not at the 15:30 close - an exit at the
   * closing bell cannot be executed reliably (V2.3). Matches the paper square-off and exit advisor (15:15). Rollback: "15:30".
   */
  intradayExitIst: z.string().regex(/^\d{2}:\d{2}$/).default(INTRADAY_EXIT_IST),
  /** After a setup closes, the same setup (same levels) isn't re-issued for this long. */
  cooldownMinutes: z.object({ INTRADAY: z.number().min(0), SWING: z.number().min(0), POSITIONAL: z.number().min(0) }).default({ INTRADAY: 60, SWING: 1440, POSITIONAL: 2880 }),
  /** How many entry-timeframe bars the entry zone stays valid after issue. */
  entryValidityBars: z.object({ INTRADAY: z.number().int().min(1), SWING: z.number().int().min(1), POSITIONAL: z.number().int().min(1) }).default({ INTRADAY: 2, SWING: 3, POSITIONAL: 2 }),
  defaultLots: z.number().int().min(1).default(1),
  exitPolicy: exitPolicy.default({ kind: "FULL_T2", version: "exit-v1" }),
  execution: z.object({ slippageBps: z.number().min(0).max(100), version: z.string() }).default({ slippageBps: 2, version: "exec-v1" }),
  evaluation: z.object({
    /** Futures-contract candles used to evaluate (fetched once from the broker, then reused from the database). */
    timeframe: z.enum(["1minute", "5minute", "15minute"]).default("1minute"),
    maxSignalsPerRun: z.number().int().min(1).max(500).default(25),
    /** Minutes to wait before each retry of a recoverable failure (last value repeats). */
    retryMinutes: z.array(z.number().positive()).min(1).default([5, 15, 60, 240]),
    maxRetries: z.number().int().min(0).default(8),
    /** A contract's candles are refreshed from the broker at most this often. */
    minSyncIntervalSeconds: z.number().int().min(30).default(300),
  }).default({}),
  /** Descriptive sample-size labels - never a claim of significance. */
  sampleThresholds: z.tuple([z.number().int(), z.number().int(), z.number().int()]).default([30, 100, 300]),
});

export type SignalsConfig = z.infer<typeof signalsConfigSchema>;

export const signalsConfig = registerEngineConfig({
  key: SIGNALS_CONFIG_KEY,
  description: "Futures signals: session rules, dedupe cooldowns, entry validity, exit policy, execution model and the evaluation job",
  schema: signalsConfigSchema,
  defaults: signalsConfigSchema.parse({}),
});
