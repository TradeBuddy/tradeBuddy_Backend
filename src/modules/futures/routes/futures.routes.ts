import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { authMiddleware } from "../../../middleware/auth.middleware.js";
import { requireLiveAccess } from "../../../middleware/liveAccess.middleware.js";
import { validate } from "../../../middleware/validation.middleware.js";
import { sendSuccess } from "../../../utils/api-response.js";
import { AppError } from "../../../utils/errors.js";
import { isEnabled } from "../../../services/featureFlags.service.js";
import { featureFlagKeys, type FeatureFlagKey } from "../../../models/engineConfig.model.js";
import { listContracts } from "../services/futuresContracts.service.js";
import { getMarketData } from "../services/futuresMarketData.service.js";
import { getRadar } from "../services/futuresRadar.service.js";
import { evidenceSummary, refreshEvidence, strategyCatalogue } from "../services/futuresEvidence.service.js";
import { listLifecycles, promoteStrategy } from "../services/futuresLifecycle.service.js";
import { logger } from "../../../utils/logger.js";
import { getRollover } from "../services/futuresRollover.service.js";
import { getPredictions } from "../services/futuresPrediction.service.js";
import * as signals from "../services/futuresSignal.service.js";
import { toXlsx } from "../replay/export.js";
import { adminMiddleware as requireAdmin } from "../../../middleware/admin.middleware.js";
import * as paper from "../services/futuresPaper.service.js";
import * as backtests from "../services/futuresBacktest.service.js";
import * as history from "../services/futuresHistory.service.js";
import * as watches from "../services/futuresWatch.service.js";
import * as autoPilot from "../autoPilot/futuresAutoPilot.service.js";
import type { AuthenticatedRequest } from "../../../types/common.types.js";
import type { ContractMonth, FuturesSegment } from "../types/marketData.types.js";

/**
 * /api/v1/futures - the Futures module's own namespace. Every route needs a session; data routes also need their
 * feature flag (404 FUTURES_FEATURE_DISABLED when off) and, for live prices, the caller's own Upstox connection
 * (same rule as every other live-data route).
 */
const router = Router();
router.use(authMiddleware);

export interface FuturesStatusDto {
  /** FUTURES_ENABLED is effectively on. */
  enabled: boolean;
  /** Effective state of every Futures flag (each already requires FUTURES_ENABLED). */
  features: Record<FeatureFlagKey, boolean>;
}

export async function futuresStatus(): Promise<FuturesStatusDto> {
  const states = await Promise.all(featureFlagKeys.map(async (key) => [key, await isEnabled(key)] as const));
  const features = Object.fromEntries(states) as Record<FeatureFlagKey, boolean>;
  return { enabled: features.FUTURES_ENABLED, features };
}

const handle =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await fn(req, res);
    } catch (error) {
      next(error);
    }
  };

/** 404 FUTURES_FEATURE_DISABLED unless the flag is effectively on. */
const featureGate = (flag: FeatureFlagKey) => async (_req: Request, _res: Response, next: NextFunction): Promise<void> => {
  try {
    if (await isEnabled(flag)) next();
    else next(new AppError("This Futures feature is not enabled", 404, "FUTURES_FEATURE_DISABLED"));
  } catch (error) {
    next(error);
  }
};

const csv = z.string().trim().transform((s) => s.split(",").map((x) => x.trim().toUpperCase()).filter(Boolean));
const marketDataQuerySchema = z.object({
  segment: z.enum(["INDEX", "STOCK"]).optional(),
  symbols: csv.optional(),
  contracts: csv.pipe(z.array(z.enum(["CURRENT", "NEXT", "FAR"]))).optional(),
});

router.get("/status", handle(async (_req, res) => sendSuccess(res, await futuresStatus(), "Futures status")));

router.get("/contracts", featureGate("FUTURES_MARKET_DATA_ENABLED"), validate(marketDataQuerySchema, "query"), handle(async (req, res) => {
  const q = req.query as unknown as { segment?: FuturesSegment; symbols?: string[]; contracts?: ContractMonth[] };
  const contracts = (await listContracts()).filter((c) =>
    (!q.segment || c.segment === q.segment) && (!q.symbols?.length || q.symbols.includes(c.underlying)) && (!q.contracts?.length || q.contracts.includes(c.contractMonth)));
  sendSuccess(res, contracts, "Futures contracts");
}));

router.get("/market-data", featureGate("FUTURES_MARKET_DATA_ENABLED"), requireLiveAccess, validate(marketDataQuerySchema, "query"), handle(async (req, res) => {
  const q = req.query as unknown as { segment?: FuturesSegment; symbols?: string[]; contracts?: ContractMonth[] };
  sendSuccess(res, await getMarketData({ segment: q.segment, symbols: q.symbols, contractMonths: q.contracts }), "Futures market data");
}));

const radarQuerySchema = z.object({
  profile: z.enum(["INTRADAY", "SWING", "POSITIONAL"]).optional(),
  segment: z.enum(["INDEX", "STOCK"]).optional(),
  signal: z.enum(["BUY", "SELL", "NO_TRADE"]).optional(),
  strategy: z.string().regex(/^FUT-\d{2}$/).optional(),
  minScore: z.coerce.number().min(0).max(100).optional(),
  status: z.enum(["EMERGING", "WATCH", "READY", "REJECTED"]).optional(),
  /** Spec §9 classification filters. */
  /** One status, or several joined by commas ("READY,WATCH,AVOID") - lets a widget fetch just what it shows. */
  classStatus: z.string().regex(/^(READY|WATCH|EMERGING|AVOID|NO_TRADE|DATA_UNAVAILABLE)(,(READY|WATCH|EMERGING|AVOID|NO_TRADE|DATA_UNAVAILABLE))*$/).optional(),
  direction: z.enum(["BUY", "SELL", "NEUTRAL"]).optional(),
  regime: z.string().max(40).optional(),
  dataStatus: z.enum(["LIVE", "FRESH", "STALE", "INCOMPLETE", "HISTORICAL_ONLY", "FEED_DISCONNECTED", "INSUFFICIENT_HISTORY", "UNAVAILABLE"]).optional(),
  sector: z.string().max(40).optional(),
  minRewardRisk: z.coerce.number().min(0).max(20).optional(),
  maxRiskPerLot: z.coerce.number().positive().optional(),
  maxMarginPerLot: z.coerce.number().positive().optional(),
});

/** Futures Opportunity Radar - research-only until a strategy passes validation. Sized for the caller. */
router.get("/radar", featureGate("FUTURES_RADAR_ENABLED"), requireLiveAccess, validate(radarQuerySchema, "query"), handle(async (req, res) => {
  const userId = (req as AuthenticatedRequest).user!.userId;
  sendSuccess(res, await getRadar(userId, req.query as never), "Futures radar");
}));

// The strategy catalogue: metadata, enabled flag and the latest validation verdict per profile + direction.
router.get("/strategies", featureGate("FUTURES_RADAR_ENABLED"), handle(async (_req, res) => sendSuccess(res, await strategyCatalogue(), "Futures strategies")));

// Which profile + strategy + side the radar may recommend (the backtest evidence gate). Before /radar/:symbol.
router.get("/evidence", featureGate("FUTURES_RADAR_ENABLED"), handle(async (_req, res) => sendSuccess(res, await evidenceSummary(), "Futures backtest evidence")));
let refreshing = false;
router.post("/evidence/refresh", requireAdmin, featureGate("FUTURES_BACKTEST_ENABLED"), handle(async (_req, res) => {
  if (refreshing) throw new AppError("A backtest refresh is already running", 409, "CONFLICT");
  refreshing = true;
  void refreshEvidence().catch((error) => logger.error({ error }, "Futures evidence refresh failed")).finally(() => { refreshing = false; });
  sendSuccess(res, { started: true }, "Backtests rerunning for every radar profile", 202);
}));
// Strategy lifecycle (admin): RESEARCH -> BACKTESTING -> HISTORICAL_PASSED -> PAPER_TESTING -> VALIDATED -> ACTIVE.
router.get("/lifecycle", requireAdmin, featureGate("FUTURES_RADAR_ENABLED"), handle(async (_req, res) => sendSuccess(res, await listLifecycles(), "Futures strategy lifecycle")));
const promoteSchema = z.object({
  profile: z.enum(["INTRADAY", "SWING", "POSITIONAL"]),
  strategyId: z.string().trim().regex(/^FUT-\d{2}$/),
  side: z.enum(["BUY", "SELL"]),
  toState: z.enum(["ACTIVE", "SUSPENDED"]),
  reason: z.string().trim().min(3).max(500),
});
router.post("/lifecycle/promote", requireAdmin, featureGate("FUTURES_RADAR_ENABLED"), validate(promoteSchema), handle(async (req, res) => {
  sendSuccess(res, await promoteStrategy(uid(req), req.body), req.body.toState === "ACTIVE" ? "Strategy approved (ACTIVE)" : "Strategy suspended");
}));
router.get("/radar/:symbol", featureGate("FUTURES_RADAR_ENABLED"), requireLiveAccess, handle(async (req, res) => {
  const userId = (req as AuthenticatedRequest).user!.userId;
  const symbol = String(req.params.symbol).toUpperCase();
  const radar = await getRadar(userId, { symbol });
  if (radar.items.length === 0) throw new AppError(`No futures prediction for ${symbol}`, 404, "NOT_FOUND");
  sendSuccess(res, { status: radar.status, predictions: radar.items }, "Futures prediction");
}));

/** Rollover analysis (current vs next month) - read-only, no automatic rolls. */
router.get("/rollover", featureGate("FUTURES_ROLLOVER_ENABLED"), featureGate("FUTURES_MARKET_DATA_ENABLED"), requireLiveAccess, handle(async (_req, res) => {
  sendSuccess(res, await getRollover(), "Futures rollover");
}));

const predictionQuerySchema = z.object({
  underlying: z.string().trim().toUpperCase().optional(),
  profile: z.enum(["INTRADAY", "SWING", "POSITIONAL"]).optional(),
  strategy: z.string().regex(/^FUT-\d{2}$/).optional(),
  result: z.enum(["TARGET", "STOP", "AMBIGUOUS", "TIMEOUT", "NO_DATA", "PENDING"]).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

/** Issued predictions (immutable) with their evaluated outcomes and a track-record summary. */
router.get("/predictions", featureGate("FUTURES_PREDICTION_ENABLED"), validate(predictionQuerySchema, "query"), handle(async (req, res) => {
  sendSuccess(res, await getPredictions(req.query as never), "Futures predictions");
}));

// --- signal history, lifecycle & analytics (v2) -------------------------------------------------------------------
const signalFilterSchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), q: z.string().max(60).optional(),
  profile: z.enum(["INTRADAY", "SWING", "POSITIONAL"]).optional(), strategy: z.string().regex(/^FUT-\d{2}$/).optional(), strategyVersion: z.coerce.number().int().optional(),
  direction: z.enum(["BUY", "SELL"]).optional(), regime: z.string().max(40).optional(), entryStatus: z.enum(["PENDING", "TRIGGERED", "NOT_TRIGGERED", "INVALID"]).optional(),
  outcome: z.string().max(40).optional(), lifecycle: z.string().max(40).optional(), highestTarget: z.coerce.number().int().min(0).max(3).optional(),
  minConfidence: z.coerce.number().optional(), maxConfidence: z.coerce.number().optional(), minNetR: z.coerce.number().optional(), maxNetR: z.coerce.number().optional(),
  dataQuality: z.enum(["OK", "ISSUE"]).optional(), contractMonth: z.enum(["CURRENT", "NEXT", "FAR"]).optional(), ended: z.literal("true").optional(),
});
const signalListSchema = signalFilterSchema.extend({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(25), sort: z.string().max(20).default("issuedAt") });
const signalGate = featureGate("FUTURES_PREDICTION_ENABLED");
const filtersOf = (q: Record<string, unknown>) => { const { page: _p, pageSize: _s, sort: _o, ...f } = q; return f as signals.SignalFilters; };

router.get("/signals", signalGate, validate(signalListSchema, "query"), handle(async (req, res) => {
  const q = req.query as unknown as z.infer<typeof signalListSchema>;
  sendSuccess(res, await signals.listSignals(filtersOf(q), q.page, q.pageSize, q.sort), "Futures signals");
}));
router.get("/signals/analytics", signalGate, validate(signalFilterSchema, "query"), handle(async (req, res) => sendSuccess(res, await signals.analytics(req.query as never), "Futures signal analytics")));
router.get("/signals/research", signalGate, handle(async (_req, res) => sendSuccess(res, await signals.researchSummary(), "Futures research forward paper trades")));
router.get("/signals/health", signalGate, handle(async (_req, res) => sendSuccess(res, await signals.health(), "Futures signal evaluation health")));
router.get("/signals/export.csv", signalGate, validate(signalFilterSchema, "query"), handle(async (req, res) => {
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="futures-signals-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(await signals.exportCsv(req.query as never));
}));
router.get("/signals/export.xlsx", signalGate, validate(signalFilterSchema, "query"), handle(async (req, res) => {
  const rows = await signals.filteredRows(req.query as never);
  const columns = rows.length ? Object.keys(rows[0]) : [];
  const xlsx = toXlsx([{ name: "Futures signals", columns, rows: rows.map((r) => columns.map((c) => { const v = (r as Record<string, unknown>)[c]; return v !== null && typeof v === "object" ? JSON.stringify(v) : (v as string | number | boolean | null); })) }]);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="futures-signals-${new Date().toISOString().slice(0, 10)}.xlsx"`);
  res.send(xlsx);
}));
router.get("/signals/:id", signalGate, handle(async (req, res) => {
  const detail = await signals.getSignal(String(req.params.id));
  if (!detail) throw new AppError("Signal not found", 404, "NOT_FOUND");
  sendSuccess(res, detail, "Futures signal");
}));
// Authorised re-evaluation (admins): re-runs the engine on the stored parameters - idempotent.
router.post("/signals/:id/reevaluate", requireAdmin, handle(async (req, res) => {
  const result = await signals.reevaluate(String(req.params.id));
  if (!result) throw new AppError("Signal not found", 404, "NOT_FOUND");
  sendSuccess(res, result, "Signal re-evaluated");
}));

// --- paper trading (independent of options paper trading) -------------------------------------------------------
const paperGate = [featureGate("FUTURES_PAPER_TRADING_ENABLED"), featureGate("FUTURES_MARKET_DATA_ENABLED")];
const uid = (req: Request) => (req as AuthenticatedRequest).user!.userId;
const price = z.number().positive().finite();
const orderSchema = z.object({
  clientOrderId: z.string().trim().min(8).max(64),
  instrumentKey: z.string().regex(/^[A-Z]+_FO\|[A-Za-z0-9]+$/),
  side: z.enum(["BUY", "SELL"]),
  lots: z.number().int().min(1).max(100),
  orderType: z.enum(["MARKET", "LIMIT"]),
  limitPrice: price.nullable().optional(),
  stopLoss: price.nullable(),
  target: price.nullable().optional(),
  predictionId: z.string().max(64).nullable().optional(),
});
const resetSchema = z.object({ capital: z.number().min(10_000).max(1e10) });

router.get("/paper/account", ...paperGate, handle(async (req, res) => sendSuccess(res, await paper.getAccount(uid(req)), "Futures paper account")));
router.post("/paper/account/reset", ...paperGate, validate(resetSchema), handle(async (req, res) => sendSuccess(res, await paper.resetAccount(uid(req), (req.body as { capital: number }).capital), "Futures paper account reset")));
router.post("/paper/orders/preview", ...paperGate, requireLiveAccess, validate(orderSchema), handle(async (req, res) => sendSuccess(res, await paper.previewOrder(uid(req), req.body), "Order preview")));
router.post("/paper/orders", ...paperGate, requireLiveAccess, validate(orderSchema), handle(async (req, res) => {
  const result = await paper.placeOrder(uid(req), req.body);
  sendSuccess(res, result, result.duplicate ? "Order already placed (same clientOrderId)" : "Order processed", result.duplicate ? 200 : 201);
}));
router.get("/paper/orders", ...paperGate, handle(async (req, res) => sendSuccess(res, await paper.listOrders(uid(req)), "Futures paper orders")));
router.post("/paper/orders/:id/cancel", ...paperGate, handle(async (req, res) => sendSuccess(res, await paper.cancelOrder(uid(req), String(req.params.id)), "Order cancelled")));
router.post("/paper/positions/:id/close", ...paperGate, requireLiveAccess, handle(async (req, res) => sendSuccess(res, await paper.closePosition(uid(req), String(req.params.id)), "Position closed")));
router.post("/paper/positions/:id/roll", ...paperGate, featureGate("FUTURES_ROLLOVER_ENABLED"), requireLiveAccess, handle(async (req, res) => sendSuccess(res, await paper.rollPosition(uid(req), String(req.params.id)), "Position rolled")));
router.get("/paper/history", ...paperGate, handle(async (req, res) => sendSuccess(res, await paper.history(uid(req)), "Futures paper history")));
// Paper auto-pilot: trades Futures Radar signals in the user's futures PAPER account only (never a broker order).
const autoPilotSchema = z.object({ enabled: z.boolean().optional(), includeResearch: z.boolean().optional() }).strict();
router.get("/paper/auto-pilot", ...paperGate, handle(async (req, res) => sendSuccess(res, await autoPilot.getStatus(uid(req)), "Futures paper auto-pilot")));
router.put("/paper/auto-pilot", ...paperGate, validate(autoPilotSchema), handle(async (req, res) => sendSuccess(res, await autoPilot.setPrefs(uid(req), req.body), "Futures paper auto-pilot updated")));

// --- "alert me" on radar contracts ------------------------------------------------------------------------------------
const radarGate = featureGate("FUTURES_RADAR_ENABLED");
const watchSchema = z.object({ instrument: z.string().trim().toUpperCase().min(1).max(30), profile: z.enum(["INTRADAY", "SWING", "POSITIONAL"]) });
router.get("/watches", radarGate, handle(async (req, res) => sendSuccess(res, await watches.listWatches(uid(req)), "Futures radar watches")));
router.post("/watches", radarGate, validate(watchSchema), handle(async (req, res) => sendSuccess(res, await watches.addWatch(uid(req), req.body.instrument, req.body.profile), "Watching", 201)));
router.delete("/watches/:profile/:instrument", radarGate, handle(async (req, res) => {
  const parsed = watchSchema.safeParse({ instrument: req.params.instrument, profile: req.params.profile });
  if (!parsed.success) throw new AppError("Unknown contract or trading style", 400, "BAD_REQUEST");
  sendSuccess(res, await watches.removeWatch(uid(req), parsed.data.instrument, parsed.data.profile), "Stopped watching");
}));
router.get("/notifications", radarGate, handle(async (req, res) => sendSuccess(res, await watches.listNotifications(uid(req)), "Futures radar notifications")));
router.post("/notifications/read", radarGate, validate(z.object({ ids: z.array(z.string().max(40)).max(100).optional() })), handle(async (req, res) => sendSuccess(res, await watches.markRead(uid(req), req.body.ids), "Marked read")));

// --- backtesting -----------------------------------------------------------------------------------------------------
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const backtestSchema = z.object({
  profile: z.enum(["INTRADAY", "SWING", "POSITIONAL"]),
  strategies: z.array(z.enum(["FUT-01", "FUT-02", "FUT-03", "FUT-04", "FUT-05", "FUT-06"])).optional(),
  segment: z.enum(["INDEX", "STOCK"]).optional(),
  symbols: z.array(z.string().trim().toUpperCase().max(30)).max(100).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  capital: z.number().min(10_000).max(1_000_000_000).optional(),
  sizing: z.enum(["FIXED_LOTS", "RISK_PERCENT"]).optional(),
  lots: z.number().int().min(1).max(100).optional(),
  riskPercent: z.number().min(0.05).max(10).optional(),
  slippageBps: z.number().min(0).max(100).optional(),
  exitAtTarget: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
});
const historySchema = z.object({ years: z.number().int().min(1).max(3).default(2), source: z.enum(["SPOT", "FUTURES"]).default("SPOT") });
const backtestGate = featureGate("FUTURES_BACKTEST_ENABLED");

router.post("/backtests", backtestGate, validate(backtestSchema), handle(async (req, res) => {
  sendSuccess(res, await backtests.startBacktest(uid(req), req.body), "Futures backtest started", 202);
}));
router.get("/backtests", backtestGate, handle(async (_req, res) => sendSuccess(res, await backtests.listBacktests(), "Futures backtests")));
// Price history behind the backtests - declared before /backtests/:id so "history" isn't read as a run id.
router.get("/backtests/history", backtestGate, handle(async (_req, res) => sendSuccess(res, await history.historyCoverage(), "Futures backtest history")));
router.post("/backtests/history", requireAdmin, backtestGate, validate(historySchema), handle(async (req, res) => {
  sendSuccess(res, await history.startHistoryLoad(uid(req), req.body.years, req.body.source), req.body.source === "FUTURES" ? "Loading futures-contract history" : "Loading price history", 202);
}));
router.get("/backtests/:id", backtestGate, handle(async (req, res) => sendSuccess(res, await backtests.getBacktest(String(req.params.id)), "Futures backtest")));
router.post("/backtests/:id/cancel", backtestGate, handle(async (req, res) => sendSuccess(res, await backtests.cancelBacktest(String(req.params.id)), "Cancelling backtest")));
router.delete("/backtests/:id", backtestGate, handle(async (req, res) => sendSuccess(res, await backtests.deleteBacktest(String(req.params.id)), "Backtest deleted")));

// Exit advice for the user's own open futures positions (paper + Upstox, read-only). Never places, modifies or closes orders.
const exitGate = [featureGate("FUTURES_MARKET_DATA_ENABLED"), featureGate("FUTURES_EXIT_ADVISOR_ENABLED"), requireLiveAccess];
router.get("/exit-advice", ...exitGate, handle(async (req, res) => {
  const { exitAdviceForUser } = await import("../exitAdvisor/exitAdvisor.service.js");
  sendSuccess(res, await exitAdviceForUser(uid(req)), "Futures exit advice");
}));
router.post("/exit-advice/check", ...exitGate, validate(z.object({
  instrumentKey: z.string().min(3).max(60),
  side: z.enum(["LONG", "SHORT"]),
  profile: z.enum(["INTRADAY", "SWING", "POSITIONAL"]),
  entryPrice: z.number().positive(),
  lots: z.number().int().positive().max(1000),
  stopLoss: z.number().positive().nullable().optional(),
  target1: z.number().positive().nullable().optional(),
  entryTime: z.string().datetime({ offset: true }).nullable().optional(),
  bestPrice: z.number().positive().nullable().optional(),
})), handle(async (req, res) => {
  const { exitAdviceForManual } = await import("../exitAdvisor/exitAdvisor.service.js");
  sendSuccess(res, await exitAdviceForManual(req.body), "Futures exit advice");
}));

// Shadow Best Radar: admin-only research view (frozen best rules on the live radar). Never READY; nothing is issued.
router.get("/best-radar", requireAdmin, featureGate("FUTURES_RADAR_ENABLED"), featureGate("FUTURES_BEST_RADAR_ENABLED"),
  validate(z.object({ profile: z.enum(["INTRADAY", "SWING", "POSITIONAL"]).optional(), capital: z.coerce.number().positive().max(1e10).optional(), accountUserId: z.string().min(5).max(40).optional() }), "query"),
  handle(async (req, res) => {
    const { getBestRadar } = await import("../bestRadar/bestRadar.service.js");
    const q = req.query as { profile?: "INTRADAY" | "SWING" | "POSITIONAL"; capital?: number; accountUserId?: string };
    sendSuccess(res, await getBestRadar({ profile: q.profile, capital: q.capital ?? null, accountUserId: q.accountUserId ?? uid(req) }), "Shadow Best Radar (research)");
  }));

router.get("/v3/forward-shadow", featureGate("FUTURES_RADAR_ENABLED"), handle(async (_req, res) => {
  const { getForwardShadowSummary } = await import("../v3/forwardShadow.service.js");
  sendSuccess(res, await getForwardShadowSummary(), "Futures V3 forward shadow summary");
}));

router.get("/v3/latest", featureGate("FUTURES_RADAR_ENABLED"), handle(async (_req, res) => {
  const { readdirSync, readFileSync, existsSync } = await import("node:fs");
  const path = await import("node:path");
  const root = path.resolve("storage", "futures-v3");
  if (!existsSync(root)) return sendSuccess(res, null, "No V3 validation run found yet");
  const dirs = readdirSync(root).sort().reverse();
  for (const d of dirs) {
    const file = path.join(root, d, "v3-summary.json");
    if (existsSync(file)) return sendSuccess(res, JSON.parse(readFileSync(file, "utf8")), "Latest Futures V3 validation summary");
  }
  return sendSuccess(res, null, "No V3 validation run found yet");
}));

router.get("/v4/latest", featureGate("FUTURES_RADAR_ENABLED"), handle(async (_req, res) => {
  const { readdirSync, readFileSync, existsSync } = await import("node:fs");
  const path = await import("node:path");
  const root = path.resolve("storage", "futures-v4");
  if (!existsSync(root)) return sendSuccess(res, null, "No V4 validation run found yet");
  const dirs = readdirSync(root).sort().reverse();
  for (const d of dirs) {
    const file = path.join(root, d, "v4-summary.json");
    if (existsSync(file)) return sendSuccess(res, JSON.parse(readFileSync(file, "utf8")), "Latest Futures V4 validation summary");
  }
  return sendSuccess(res, null, "No V4 validation run found yet");
}));

export default router;
