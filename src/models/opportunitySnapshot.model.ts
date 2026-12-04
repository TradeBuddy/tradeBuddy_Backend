import { z } from "zod";
import type { StrategyType, ScoreBreakdownDto, StrategyLegDto } from "./strategy.model.js";

export type OpportunityStatusType = "EMERGING" | "WATCH" | "READY" | "WEAKENING" | "INVALIDATED" | "EXPIRED";
export type OutcomeStatusType = "PENDING" | "WIN" | "LOSS" | "EXPIRED" | "INVALIDATED";

export const updateSnapshotOutcomeSchema = z.object({
  outcomeStatus: z.enum(["PENDING", "WIN", "LOSS", "EXPIRED", "INVALIDATED"]),
  realizedPnl: z.number().optional(),
  maxFavourableExcursion: z.number().min(0).optional(),
  maxAdverseExcursion: z.number().min(0).optional(),
  outcomeNotes: z.string().max(500).optional(),
  /** Underlying close on the settlement date - lets calibration check the direction call, not just P&L. */
  spotAtSettlement: z.number().positive().optional(),
});

export type UpdateSnapshotOutcomeInput = z.infer<typeof updateSnapshotOutcomeSchema>;

export const listSnapshotsQuerySchema = z.object({
  underlyingSymbol: z.string().optional(),
  strategy: z.string().optional(),
  regimeCondition: z.string().optional(),
  status: z.enum(["EMERGING", "WATCH", "READY", "WEAKENING", "INVALIDATED", "EXPIRED"]).optional(),
  outcomeStatus: z.enum(["PENDING", "WIN", "LOSS", "EXPIRED", "INVALIDATED"]).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export type ListSnapshotsQueryInput = z.infer<typeof listSnapshotsQuerySchema>;

/** GET /radar/history - the signals of the last `days` days, with their paper results. */
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");

export const signalHistoryQuerySchema = z
  .object({
    days: z.coerce.number().int().min(1).max(30).default(1),
    symbol: z.string().trim().min(1).max(30).optional(),
    /** Comma-separated underlyings (the viewer's radar stock selection) - only these. */
    symbols: z
      .string()
      .max(10_000)
      .transform((value) => value.split(",").map((part) => part.trim().toUpperCase()).filter(Boolean))
      .optional(),
    state: z.enum(["LIVE", "ENDED"]).optional(),
    outcome: z.enum(["WIN", "LOSS", "FLAT", "PENDING"]).optional(),
    /** Why an ended setup ended (signalHistory.pastCategory). */
    category: z.enum(["COMPLETED", "EXPIRED", "INVALIDATED", "REPLACED", "NO_LONGER_SUITABLE"]).optional(),
    /** First-seen date range (IST days, inclusive) - replaces `days` when given; at most a year. */
    from: isoDay.optional(),
    to: isoDay.optional(),
    sort: z.enum(["NEWEST", "OLDEST", "SYMBOL"]).default("NEWEST"),
    /** The Past tab's dropdowns: only these stocks (within the viewer's), only this strategy. */
    only: z
      .string()
      .max(2_000)
      .transform((value) => value.split(",").map((part) => part.trim().toUpperCase()).filter(Boolean))
      .optional(),
    strategy: z.string().trim().max(40).regex(/^[A-Z_]+$/, "unknown strategy").optional(),
    /** Search the stock or strategy ("tcs", "bull call"). */
    q: z.string().trim().max(40).optional().transform((value) => value || undefined),
    /** The viewer's Radar baseline from Configurations: model-fit floor, strategies within their risk ceiling, markets. */
    minFit: z.coerce.number().min(0).max(100).optional(),
    strategies: z
      .string()
      .max(2_000)
      .transform((value) => value.split(",").map((part) => part.trim().toUpperCase()).filter(Boolean))
      .optional(),
    markets: z
      .string()
      .max(200)
      .transform((value) => value.split(",").map((part) => part.trim().toUpperCase()).filter(Boolean))
      .pipe(z.array(z.enum(["NIFTY", "BANKNIFTY", "FINNIFTY", "SENSEX", "STOCKS"])))
      .optional(),
    /** Paged mode: page + pageSize. Without `page`, the first `limit` rows (the original behaviour). */
    page: z.coerce.number().int().min(1).optional(),
    pageSize: z.coerce.number().int().refine((n) => [10, 25, 50, 100].includes(n), "pageSize must be 10, 25, 50 or 100").default(25),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: "from must be on or before to", path: ["from"] })
  .refine((q) => !q.from || !q.to || Date.parse(`${q.to}T00:00:00Z`) - Date.parse(`${q.from}T00:00:00Z`) <= 366 * 86_400_000, { message: "date range is at most a year", path: ["to"] });

export interface OpportunitySnapshotDto {
  id: string;
  underlyingSymbol: string;
  strategy: StrategyType;
  status: OpportunityStatusType;
  score: number;
  scoreBreakdown: ScoreBreakdownDto;
  regimeCondition: string;
  regimeSentiment: string;
  indiaVix: number | null;
  eventRiskLevel: string | null;
  eventName: string | null;
  legs: StrategyLegDto[];
  netPremium: number;
  maxLoss: number | null;
  maxProfit: number | null;
  breakevens: number[];
  riskRewardRatio: number | null;
  spotPriceAtGeneration: number;
  expiry: string;
  generatedAt: string;
  outcomeStatus: OutcomeStatusType;
  realizedPnl: number | null;
  maxFavourableExcursion: number | null;
  maxAdverseExcursion: number | null;
  closedAt: string | null;
  outcomeNotes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MetricGroupDto {
  category: string;
  totalSetups: number;
  readySetups: number;
  closedTrades: number;
  wins: number;
  losses: number;
  winRatePercent: number;
  avgRealizedPnl: number;
  avgMfe: number;
  avgMae: number;
  profitFactor: number | null;
}

export interface PerformanceMetricsDto {
  overall: {
    totalSetupsGenerated: number;
    readySetupsCount: number;
    watchSetupsCount: number;
    emergingSetupsCount: number;
    pendingEvaluationCount: number;
    closedTradesCount: number;
    wins: number;
    losses: number;
    winRatePercent: number;
    totalRealizedPnl: number;
    avgRealizedPnl: number;
    avgMaxFavourableExcursion: number;
    avgMaxAdverseExcursion: number;
    profitFactor: number | null;
  };
  byStrategy: MetricGroupDto[];
  byRegime: MetricGroupDto[];
  byVixTier: MetricGroupDto[];
  byUnderlying: MetricGroupDto[];
  byExpiryDistance: MetricGroupDto[];
  computedAt: string;
}
