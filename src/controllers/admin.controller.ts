import type { NextFunction, Request, Response } from "express";
import { sendSuccess } from "../utils/api-response.js";
import { NotFoundError } from "../utils/errors.js";
import * as strategyConfigService from "../services/strategyConfig.service.js";
import * as performanceAnalyticsService from "../services/performanceAnalytics.service.js";
import * as adminUsersService from "../services/adminUsers.service.js";
import * as signalBoardService from "../services/signalBoard.service.js";
import { startValidationInBackground, TRADER_TYPE_HORIZON, validationRunStatus } from "../services/strategyEvidence.service.js";
import * as snapshotRepository from "../repositories/opportunitySnapshot.repository.js";
import type { UpdateStrategyConfigInput } from "../models/adminConfig.model.js";
import type { ListSnapshotsQueryInput, UpdateSnapshotOutcomeInput } from "../models/opportunitySnapshot.model.js";
import type { ApplyFeatureWeightInput, RunBacktestInput, RunIndicatorValidationInput, RunOiValidationInput, SetSafeModeInput, ValidateStrategiesInput } from "../models/adminConfig.model.js";
import { STRATEGY_CATALOG } from "../services/strategyCatalog.js";
import * as oiValidationService from "../services/oiValidation.service.js";
import * as indicatorValidationService from "../services/indicatorValidation.service.js";
import * as featureWeightsService from "../services/featureWeights.service.js";
import type { AuthenticatedRequest } from "../types/common.types.js";
import * as backtestService from "../services/backtest.service.js";
import { retrieve } from "../services/retrieval.service.js";
import * as systemHealthService from "../services/systemHealth.service.js";
import * as modelHealthService from "../services/modelHealth.service.js";
import { getSafeModePolicy, setManualSafeMode } from "../services/safeMode.service.js";

export async function getConfig(_req: Request, res: Response, next: NextFunction) {
  try {
    const config = await strategyConfigService.getActiveConfig();
    return sendSuccess(res, config, "Strategy configuration retrieved successfully");
  } catch (error) {
    next(error);
    return;
  }
}

export async function updateConfig(req: Request, res: Response, next: NextFunction) {
  try {
    const input = req.body as UpdateStrategyConfigInput;
    const config = await strategyConfigService.updateConfig(input);
    return sendSuccess(res, config, "Strategy configuration updated successfully");
  } catch (error) {
    next(error);
    return;
  }
}

export async function resetConfig(_req: Request, res: Response, next: NextFunction) {
  try {
    const config = await strategyConfigService.resetConfigToDefaults();
    return sendSuccess(res, config, "Strategy configuration reset to defaults");
  } catch (error) {
    next(error);
    return;
  }
}

export async function listSnapshots(req: Request, res: Response, next: NextFunction) {
  try {
    const filter = req.query as unknown as ListSnapshotsQueryInput;
    const result = await snapshotRepository.findMany(filter);
    const dtos = result.items.map(performanceAnalyticsService.mapSnapshotToDto);

    return sendSuccess(
      res,
      {
        items: dtos,
        total: result.total,
        page: result.page,
        limit: result.limit,
        totalPages: result.totalPages,
      },
      "Opportunity snapshots retrieved successfully"
    );
  } catch (error) {
    next(error);
    return;
  }
}

export async function getSnapshotDetails(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params;
    const snapshot = await snapshotRepository.findById(id);

    if (!snapshot) {
      throw new NotFoundError(`Opportunity snapshot '${id}' not found`);
    }

    return sendSuccess(
      res,
      performanceAnalyticsService.mapSnapshotToDto(snapshot),
      "Snapshot details retrieved successfully"
    );
  } catch (error) {
    next(error);
    return;
  }
}

export async function updateSnapshotOutcome(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params;
    const input = req.body as UpdateSnapshotOutcomeInput;
    const updated = await snapshotRepository.updateOutcome(id, input);

    return sendSuccess(
      res,
      performanceAnalyticsService.mapSnapshotToDto(updated),
      "Snapshot outcome updated successfully"
    );
  } catch (error) {
    next(error);
    return;
  }
}

export async function evaluateSnapshot(req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = req.params;
    const evaluated = await performanceAnalyticsService.evaluateSnapshotOutcome(id);

    return sendSuccess(res, evaluated, "Snapshot evaluated successfully against market data");
  } catch (error) {
    next(error);
    return;
  }
}

export async function evaluateBatchSnapshots(req: Request, res: Response, next: NextFunction) {
  try {
    const limit = req.query.limit ? Number(req.query.limit) : 20;
    const result = await performanceAnalyticsService.evaluateBatchPendingSnapshots(limit);

    return sendSuccess(res, result, `Evaluated ${result.evaluated} pending opportunity snapshots`);
  } catch (error) {
    next(error);
    return;
  }
}

export async function getPerformanceMetrics(req: Request, res: Response, next: NextFunction) {
  try {
    const { from, to, underlyingSymbol, strategy } = req.query;
    const filter = {
      from: from ? new Date(String(from)) : undefined,
      to: to ? new Date(String(to)) : undefined,
      underlyingSymbol: underlyingSymbol ? String(underlyingSymbol) : undefined,
      strategy: strategy ? String(strategy) : undefined,
    };

    const metrics = await performanceAnalyticsService.getPerformanceMetrics(filter);
    return sendSuccess(res, metrics, "Performance metrics retrieved successfully");
  } catch (error) {
    next(error);
    return;
  }
}

/** Signal board: radar setups next to the TradingView indicators and every auto-pilot buy check. ?symbols=NIFTY,SENSEX&traderType=SWING_TRADER */
export async function getSignalBoard(req: Request, res: Response, next: NextFunction) {
  try {
    const symbols = typeof req.query.symbols === "string" && req.query.symbols.trim() ? req.query.symbols.split(",").slice(0, 20) : undefined;
    const traderType = typeof req.query.traderType === "string" && req.query.traderType in TRADER_TYPE_HORIZON ? (req.query.traderType as keyof typeof TRADER_TYPE_HORIZON) : null;
    return sendSuccess(res, await signalBoardService.getSignalBoard(symbols, traderType), "Signal board");
  } catch (error) {
    next(error);
    return;
  }
}

/** Starts the strategy backtest in the background and stores the verdicts. Body: { scopes?: ["INDEX" | "STOCK"] }. */
export async function runStrategyVerdicts(req: Request, res: Response, next: NextFunction) {
  try {
    const raw: unknown[] = Array.isArray(req.body?.scopes) ? req.body.scopes : [];
    const scopes = raw.filter((scope): scope is "INDEX" | "STOCK" => scope === "INDEX" || scope === "STOCK");
    const started = startValidationInBackground(scopes.length ? scopes : undefined);
    return sendSuccess(res, { started, ...validationRunStatus() }, started ? "Strategy backtest started" : "A strategy backtest is already running");
  } catch (error) {
    next(error);
    return;
  }
}

/** Status of the on-demand strategy backtest. */
export async function getStrategyVerdictRun(_req: Request, res: Response, next: NextFunction) {
  try {
    return sendSuccess(res, validationRunStatus(), "Strategy backtest status");
  } catch (error) {
    next(error);
    return;
  }
}

/** Admin live user-management grid: every user's card + a board summary. */
export async function getLiveUsers(req: Request, res: Response, next: NextFunction) {
  try {
    return sendSuccess(res, await adminUsersService.getLiveUsersOverview({ since: parseSince(req.query.since) }), "Live users");
  } catch (error) {
    next(error);
    return;
  }
}

/** `?since=<ISO time>` for the period view; anything unparseable means all time. */
export function parseSince(raw: unknown): Date | null {
  if (typeof raw !== "string" || !raw) return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Admin: one user's full detail (card, P&L dashboard, every locked trade, watchlist). */
export async function getUserDetail(req: Request, res: Response, next: NextFunction) {
  try {
    const detail = await adminUsersService.getUserDetail(String(req.params.id));
    if (!detail) throw new NotFoundError("User not found");
    return sendSuccess(res, detail, "User detail");
  } catch (error) {
    next(error);
    return;
  }
}

/** Rulebook Parts 69-71: walk-forward backtest of the live prediction engine on stored daily candles. */
export async function runBacktest(req: Request, res: Response, next: NextFunction) {
  try {
    const input = req.body as RunBacktestInput;
    const result = await backtestService.runBacktestForSymbol({
      symbol: input.symbol,
      from: input.from ? new Date(input.from) : undefined,
      to: input.to ? new Date(input.to) : undefined,
      horizonDays: input.horizonDays,
      trainBars: input.trainBars,
      testBars: input.testBars,
    });
    // Per-trade rows can be long; return them only when asked.
    const body = input.includeTrades ? result : { ...result, trades: undefined };
    return sendSuccess(res, body, `Walk-forward backtest over ${result.bars} daily bars`);
  } catch (error) {
    next(error);
    return;
  }
}

/** Radar spec §§19-20: walk-forward on every symbol, pooled per strategy, with EDGE / NO_EDGE / INCONCLUSIVE and recommendations (never auto-applied). */
export async function validateStrategies(req: Request, res: Response, next: NextFunction) {
  try {
    const input = req.body as ValidateStrategiesInput;
    const result = await backtestService.validateAcrossSymbols(
      {
        symbols: input.symbols,
        from: input.from ? new Date(input.from) : undefined,
        to: input.to ? new Date(input.to) : undefined,
        horizonDays: input.horizonDays,
        trainBars: input.trainBars,
        testBars: input.testBars,
      },
      Object.keys(STRATEGY_CATALOG)
    );
    return sendSuccess(res, result, `Validated ${result.strategies.length} strategies across ${result.symbols.length} symbols`);
  } catch (error) {
    next(error);
    return;
  }
}

/** Rulebook Part 75: drift + calibration of settled predictions. */
export async function getModelHealth(req: Request, res: Response, next: NextFunction) {
  try {
    const health = await modelHealthService.getModelHealth(req.query.refresh === "true");
    return sendSuccess(res, health, "Model health computed");
  } catch (error) {
    next(error);
    return;
  }
}

/** Rulebook Part 76: current safe-mode policy. */
export async function getSafeMode(_req: Request, res: Response, next: NextFunction) {
  try {
    return sendSuccess(res, getSafeModePolicy(), "Safe mode status");
  } catch (error) {
    next(error);
    return;
  }
}

/** Manual safe-mode override (level null = back to automatic). */
export async function setSafeMode(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const { level, minutes } = req.body as SetSafeModeInput;
    return sendSuccess(res, setManualSafeMode(level, req.user?.email ?? "admin", minutes), "Safe mode updated");
  } catch (error) {
    next(error);
    return;
  }
}

/** RAG transparency: which playbook sections a question would retrieve (GET /admin/knowledge/search?q=...&strategy=IRON_CONDOR). */
export async function searchKnowledge(req: Request, res: Response, next: NextFunction) {
  try {
    const query = String(req.query.q ?? "");
    const strategy = req.query.strategy ? String(req.query.strategy) : undefined;
    const results = retrieve(query, { k: Number(req.query.k ?? 5), contextTags: strategy ? [strategy] : [] });
    return sendSuccess(res, results, `${results.length} playbook sections retrieved`);
  } catch (error) {
    next(error);
    return;
  }
}

/** Audit §§29-33: out-of-sample validation of every gated OI feature on stored snapshots. */
export async function runOiValidation(req: Request, res: Response, next: NextFunction) {
  try {
    const input = req.body as RunOiValidationInput;
    const report = await oiValidationService.runOiValidation(input);
    return sendSuccess(res, report, `OI validation over ${report.sessions} sessions`);
  } catch (error) {
    next(error);
    return;
  }
}

/** Out-of-sample validation of the TradingView indicator read (TA_INDICATORS) on stored daily candles. */
export async function runIndicatorValidation(req: Request, res: Response, next: NextFunction) {
  try {
    const input = req.body as RunIndicatorValidationInput;
    const report = await indicatorValidationService.runIndicatorValidation(input);
    return sendSuccess(res, report, `Indicator validation over ${report.symbols.length} symbols: ${report.verdict.verdict}`);
  } catch (error) {
    next(error);
    return;
  }
}

export async function getFeatureWeights(_req: Request, res: Response, next: NextFunction) {
  try {
    return sendSuccess(res, featureWeightsService.getFeatureStatuses(), "Gated feature weights");
  } catch (error) {
    next(error);
    return;
  }
}

/** Turns a gated feature on - refused unless its latest out-of-sample verdict is KEEP. */
export async function applyFeatureWeight(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const { feature, weight } = req.body as ApplyFeatureWeightInput;
    const status = await featureWeightsService.applyValidatedWeight(feature, weight, req.user?.email ?? "admin");
    return sendSuccess(res, status, `${feature} weight applied`);
  } catch (error) {
    next(error);
    return;
  }
}

/** Production assumptions check: broker field presence, schema migrations, feed, news, safe mode, gated features. */
export async function getSystemHealth(_req: Request, res: Response, next: NextFunction) {
  try {
    return sendSuccess(res, await systemHealthService.getSystemHealth(), "System health");
  } catch (error) {
    next(error);
    return;
  }
}
