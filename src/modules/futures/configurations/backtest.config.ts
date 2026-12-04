import { z } from "zod";
import { registerEngineConfig } from "../../../models/engineConfig.model.js";

/**
 * Versioned Futures backtest settings (spec Part J). Execution assumptions are deliberately conservative; the
 * promotion bar is the spec's §48 initial target.
 */
export const BACKTEST_CONFIG_KEY = "futures.backtest";

export const backtestConfigSchema = z.object({
  /** Slippage per fill in basis points of price, against the trade (entry and exit). */
  slippageBps: z.number().min(0).max(100).default(2),
  /** Bid/ask spread assumed for the liquidity check and score (no historical book). */
  assumedSpreadPercent: z.number().min(0).max(1).default(0.03),
  /** Which target closes the trade. */
  exitAtTarget: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(2),
  /** Time exit in entry-timeframe bars; INTRADAY also exits at each session's close. */
  maxHoldingBars: z.object({ INTRADAY: z.number().int().positive(), SWING: z.number().int().positive(), POSITIONAL: z.number().int().positive() })
    .default({ INTRADAY: 25, SWING: 70, POSITIONAL: 60 }),
  folds: z.number().int().min(2).max(12).default(4),
  bootstrapIterations: z.number().int().min(100).max(10_000).default(1000),
  bootstrapBlock: z.number().int().min(1).max(50).default(5),
  /** §48 promotion bar. */
  minimumTrades: z.number().int().min(1).default(30),
  minimumProfitFactor: z.number().min(0).default(1.3),
});

export type BacktestConfig = z.infer<typeof backtestConfigSchema>;

export const backtestConfig = registerEngineConfig({
  key: BACKTEST_CONFIG_KEY,
  description: "Futures backtesting: slippage, assumed spread, exits, walk-forward folds, bootstrap and the promotion bar",
  schema: backtestConfigSchema,
  defaults: backtestConfigSchema.parse({}),
});
