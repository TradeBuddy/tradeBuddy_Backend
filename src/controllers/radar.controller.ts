import type { Request, Response, NextFunction } from "express";
import type { AuthenticatedRequest } from "../types/common.types.js";
import * as radarService from "../services/radar.service.js";
import * as changeLogRepository from "../repositories/predictionChangeLog.repository.js";
import * as strategyService from "../services/strategy.service.js";
import * as signalHistoryService from "../services/signalHistory.service.js";
import * as radarSelectionService from "../services/radarSelection.service.js";
import type { RadarSelectionInput } from "../models/radarSelection.model.js";
import type { SignalHistoryQuery } from "../services/signalHistory.service.js";
import { generatePayoffCurve } from "../services/payoff.service.js";
import * as timeframeSignalService from "../services/timeframeSignal.service.js";
import * as marketService from "../services/market.service.js";
import * as userRepository from "../repositories/user.repository.js";
import * as instrumentRepository from "../repositories/instrument.repository.js";
import { NotFoundError } from "../utils/errors.js";
import { env } from "../config/env.js";
import { gapFadeSymbolsFor, indicatorSuggestion, intradayIndicatorRead, istMinutes, readConfig } from "../services/autoPilot.service.js";
import type { TraderType } from "@prisma/client";
import type {
  ScoredOpportunityDto,
  StrategyType,
} from "../models/strategy.model.js";

export async function getTopOpportunities(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    // Exactly what the live socket sends this viewer (radar.gateway): the shared scan, made theirs by
    // personalizeSummary - which runs their own scan only when their trader type needs one. A fresh personal scan on
    // every page load was a full engine run per visit, and its READY confirmation started over each time, so the
    // first paint showed qualified setups as "waiting for confirmation" that the live list showed as Ready.
    const userId = req.user?.userId;
    const shared = await radarService.getRadarSummary();
    const summary = userId ? await radarService.personalizeSummary(shared, userId, { ownScan: true }) : shared;
    res.status(200).json({
      success: true,
      data: summary,
      message: "Radar summary and top opportunities fetched successfully",
    });
  } catch (error) {
    next(error);
  }
}

export async function getAlerts(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const since = typeof req.query.since === "string" ? new Date(req.query.since) : undefined;

    // Signed in: only alerts for the stocks on their Radar (plus market-wide ones). Signed out: everything.
    const alerts = await radarService.getRecentAlerts(limit, since && !isNaN(since.getTime()) ? since : undefined, req.user?.userId);

    res.status(200).json({
      success: true,
      data: alerts,
      message: "Radar alert history fetched successfully",
    });
  } catch (error) {
    next(error);
  }
}

export async function triggerScan(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const summary = await radarService.scanRadarNow(req.user?.userId);
    res.status(200).json({
      success: true,
      data: summary,
      message: "Radar scan completed successfully",
    });
  } catch (error) {
    next(error);
  }
}

export async function getPayoffCurve(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { symbol, strategy, spotPrice, lotSize } = req.query;

    if (!symbol || typeof symbol !== "string") {
      res
        .status(400)
        .json({ success: false, error: "symbol query parameter is required" });
      return;
    }

    const opportunityResult = await strategyService.findOpportunity(symbol);
    const targetStrategy =
      (strategy as StrategyType) ??
      opportunityResult.opportunities[0]?.strategy;

    const matchedOpp =
      opportunityResult.opportunities.find(
        (o: ScoredOpportunityDto) => o.strategy === targetStrategy,
      ) ?? opportunityResult.opportunities[0];

    if (!matchedOpp) {
      res.status(200).json({
        success: true,
        data: {
          points: [],
          strategy: targetStrategy,
          spotPrice: Number(spotPrice) || 0,
        },
        message: "No opportunity available to build curve",
      });
      return;
    }

    const spot = Number(spotPrice) || opportunityResult.regime.indicators.ltp;
    const size = Number(lotSize) || matchedOpp.legs[0]?.lotSize || 1;
    const points = generatePayoffCurve(
      matchedOpp.strategy,
      matchedOpp.legs,
      spot,
      size,
    );

    res.status(200).json({
      success: true,
      data: {
        underlyingSymbol: symbol,
        strategy: matchedOpp.strategy,
        spotPrice: spot,
        lotSize: size,
        points,
        breakevens: matchedOpp.payoff.breakevens,
        maxProfit: matchedOpp.payoff.maxProfit,
        maxLoss: matchedOpp.payoff.maxLoss,
        netGreeks: matchedOpp.netGreeks,
        probabilityOfProfit: matchedOpp.probabilityOfProfit,
      },
      message: "Payoff curve generated successfully",
    });
  } catch (error) {
    next(error);
  }
}

/** Part 41: structured "what changed" history - old state, new state, trigger, reasons, affected data. */
export async function getChanges(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const symbol = typeof req.query.symbol === "string" && req.query.symbol ? req.query.symbol : undefined;
    const limit = Math.min(500, Number(req.query.limit ?? 100) || 100);
    const rows = await changeLogRepository.findRecent(symbol, limit);
    res.json({ success: true, data: rows });
  } catch (error) {
    next(error);
  }
}

/** Every signal of the window - including the ones that came and went - with timing and paper results. */
/** Every underlying the radar scans - the stock picker's list. */
export async function getUniverse(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await radarSelectionService.getUniverse(), message: "Radar universe" });
  } catch (error) {
    next(error);
  }
}

/** The caller's own radar stock selection (ALL until saved). */
export async function getSelection(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await radarSelectionService.getSelection(req.user!.userId), message: "Radar stock selection" });
  } catch (error) {
    next(error);
  }
}

/** Saves the caller's own selection - the user id comes from the token, never the request body. */
export async function saveSelection(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await radarSelectionService.saveSelection(req.user!.userId, req.body as RadarSelectionInput), message: "Radar stock selection saved" });
  } catch (error) {
    next(error);
  }
}

export async function getHistory(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const query = req.query as unknown as SignalHistoryQuery; // validated and coerced by the route
    res.json({ success: true, data: await signalHistoryService.getSignalHistory(query), message: "Signal history" });
  } catch (error) {
    next(error);
  }
}

/**
 * The multi-timeframe read of one symbol for the caller's trader type (or `?traderType=` to preview another):
 * each timeframe's trend, levels and data quality plus the BUY / WATCH / AVOID decision. Null data = no trader
 * type chosen yet.
 */
export async function getTimeframes(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const symbol = String(req.params.symbol).toUpperCase();
    const query = req.query as { traderType?: TraderType };
    const traderType = query.traderType ?? (await userRepository.findById(req.user!.userId))?.traderType ?? null;
    if (!traderType) {
      res.json({ success: true, data: null, message: "Choose a trader type in Preferences to get a timeframe recommendation" });
      return;
    }
    const instrument = await instrumentRepository.findBySymbol(symbol);
    if (!instrument) throw new NotFoundError(`Unknown symbol '${symbol}'`);
    const tick = marketService.getCurrentTick(instrument.instrumentKey);
    const data = await timeframeSignalService.multiTimeframeFor(symbol, traderType, tick?.ltp ?? null);
    res.json({ success: true, data, message: "Multi-timeframe analysis" });
  } catch (error) {
    next(error);
  }
}

/** Every trader type's timeframe profile as configured (defaults + admin overrides). */
export async function getTimeframeProfiles(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await timeframeSignalService.timeframeProfiles(), message: "Trader timeframe profiles" });
  } catch (error) {
    next(error);
  }
}

const INDEX_MARKETS = ["NIFTY", "BANKNIFTY", "SENSEX", "FINNIFTY"];

/**
 * The indicator suggestions INDICATOR-mode auto-pilot acts on (5-minute indicator read per index): the user's index
 * markets, each with its score, the indicators behind it, BUY_CALL / BUY_PUT / WAIT and whether auto-pilot trades it.
 */
export async function getIndicatorSignals(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const user = req.user?.userId ? await userRepository.findById(req.user.userId) : null;
    if (!user) throw new NotFoundError("User not found");
    const cfg = readConfig(user);
    const markets = (user.preferredMarkets ?? []).map((market) => market.toUpperCase()).filter((market) => INDEX_MARKETS.includes(market));
    const symbols = markets.length ? markets : INDEX_MARKETS.slice(0, 3);
    const traded = new Set(gapFadeSymbolsFor(env.autoPilot.indicatorSymbols, cfg.symbols, user.preferredMarkets));
    const now = Date.now();
    const signals = await Promise.all(
      symbols.map(async (symbol) => {
        const read = await intradayIndicatorRead(symbol, now);
        return { symbol, score: read?.score ?? null, detail: read?.detail ?? null, components: read?.components ?? [], ...indicatorSuggestion(read, istMinutes(now)), autoTraded: traded.has(symbol) };
      })
    );
    res.json({ success: true, data: { mode: cfg.mode, autoPilotEnabled: cfg.enabled, asOf: new Date(now).toISOString(), signals }, message: "Indicator suggestions" });
  } catch (error) {
    next(error);
  }
}

/** Auto-trade signals: the Auto-pilot's own live signals and plan, plus its real closed-trade record (read-only). */
export async function getAutoSignals(_req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { radarSignalsView } = await import("../services/radarSignals.service.js");
    res.json({ success: true, data: await radarSignalsView(), message: "What to buy now - CE / PE" });
  } catch (error) {
    next(error);
  }
}

export async function getRealMoney(_req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { realMoneyView } = await import("../services/playbookPaper.js");
    res.json({ success: true, data: realMoneyView(), message: "Which tested setups are ready for real money" });
  } catch (error) {
    next(error);
  }
}
