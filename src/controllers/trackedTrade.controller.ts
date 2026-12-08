import type { NextFunction, Response } from "express";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { sendSuccess } from "../utils/api-response.js";
import { BadRequestError } from "../utils/errors.js";
import { strategyTypeValues, type StrategyType } from "../models/strategy.model.js";
import type { EnterTradeInput, ExitTradeInput, ListTradesQuery, LockTradeInput, RollTradeInput, TradeRulesInput } from "../models/trackedTrade.model.js";
import * as trackedTradeService from "../services/trackedTrade.service.js";
import { buildEndOfDayReport, buildReportCalendar, buildTradingReport, renderEndOfDayMarkdown } from "../services/endOfDayReport.service.js";
import { withAutoPilotLevels } from "../services/autoPilot.service.js";
import { confirmTradeRecorded } from "../services/notifications/tradeNotices.js";

type Handler = (req: AuthenticatedRequest, res: Response, next: NextFunction) => Promise<void>;

/** Every handler acts as req.user only - ids from the URL are always resolved within that user's own trades. */
const handle =
  (fn: (req: AuthenticatedRequest, res: Response) => Promise<void>): Handler =>
  async (req, res, next) => {
    try {
      await fn(req, res);
    } catch (error) {
      next(error);
    }
  };

const userId = (req: AuthenticatedRequest) => req.user!.userId;
const id = (req: AuthenticatedRequest) => String(req.params.id);

/** Legacy "I took this trade" (lock + entered in one step). */
export async function openTrade(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { symbol, strategy, lots, expectedEntryPerUnit } = req.body ?? {};
    if (typeof symbol !== "string" || !symbol) throw new BadRequestError("symbol is required");
    if (!strategyTypeValues.includes(strategy)) throw new BadRequestError("strategy is invalid");
    const trade = await trackedTradeService.openTrade(userId(req), {
      symbol,
      strategy: strategy as StrategyType,
      lots: typeof lots === "number" ? lots : undefined,
      expectedEntryPerUnit: typeof expectedEntryPerUnit === "number" ? expectedEntryPerUnit : undefined,
      expectedLegs: (req.body as LockTradeInput).expectedLegs,
      confirmChangedContracts: (req.body as LockTradeInput).confirmChangedContracts,
      confirmEntryMoved: (req.body as LockTradeInput).confirmEntryMoved,
    });
    const dto = trackedTradeService.toTradeDto(trade);
    sendSuccess(res, dto, "Trade is now being monitored", 201);
    confirmTradeRecorded(userId(req), dto, "ENTRY");
  } catch (error) {
    next(error);
  }
}

export const lockTrade = handle(async (req, res) => {
  const trade = await trackedTradeService.lockOpportunity(userId(req), req.body as LockTradeInput);
  const dto = trackedTradeService.toTradeDto(trade);
  sendSuccess(res, dto, "Locked - monitoring the original setup", 201);
  confirmTradeRecorded(userId(req), dto, "ENTRY"); // only when it was locked as already bought
});

export const listTrades = handle(async (req, res) => {
  const list = await trackedTradeService.listLockedTrades(userId(req), req.query as unknown as ListTradesQuery);
  await withAutoPilotLevels(userId(req), list.items);
  sendSuccess(res, list, "Locked trades");
});

export const getTrade = handle(async (req, res) => {
  const detail = await trackedTradeService.getTradeDetail(userId(req), id(req));
  await withAutoPilotLevels(userId(req), [detail.trade]);
  sendSuccess(res, detail, "Locked trade");
});

export const getHistory = handle(async (req, res) => {
  const { page, pageSize } = req.query as unknown as { page: number; pageSize: number };
  sendSuccess(res, await trackedTradeService.getHistory(userId(req), id(req), page, pageSize), "Trade history");
});

export const compareTrade = handle(async (req, res) => {
  sendSuccess(res, await trackedTradeService.compareTrade(userId(req), id(req)), "Original vs current");
});

export const nextSetups = handle(async (req, res) => {
  sendSuccess(res, await trackedTradeService.nextSetups(userId(req), id(req)), "What to consider next");
});

export const getOutcomes = handle(async (req, res) => {
  sendSuccess(res, await trackedTradeService.getOutcomes(userId(req)), "Tracked outcomes");
});

export const pauseTrade = handle(async (req, res) => {
  sendSuccess(res, await trackedTradeService.pauseTrade(userId(req), id(req)), "Monitoring paused");
});

export const resumeTrade = handle(async (req, res) => {
  sendSuccess(res, await trackedTradeService.resumeTrade(userId(req), id(req)), "Monitoring resumed");
});

export const enterTrade = handle(async (req, res) => {
  const dto = await trackedTradeService.enterTrade(userId(req), id(req), req.body as EnterTradeInput);
  sendSuccess(res, dto, "Marked as entered");
  confirmTradeRecorded(userId(req), dto, "ENTRY");
});

export const exitTrade = handle(async (req, res) => {
  const dto = await trackedTradeService.exitTrade(userId(req), id(req), req.body as ExitTradeInput);
  sendSuccess(res, dto, "Exit recorded");
  confirmTradeRecorded(userId(req), dto, "EXIT");
});

export const recordLegFill = handle(async (req, res) => {
  const { lots, price } = req.body as { lots: number; price: number };
  sendSuccess(res, await trackedTradeService.recordLegFill(userId(req), id(req), Number(req.params.index), { lots, price }), "Leg fill recorded");
});

export const archiveTrade = handle(async (req, res) => {
  sendSuccess(res, await trackedTradeService.archiveTrade(userId(req), id(req), (req.body as { reason?: string } | undefined)?.reason ?? null), "Unlocked and archived");
});

export const rollTrade = handle(async (req, res) => {
  sendSuccess(res, await trackedTradeService.rollTrade(userId(req), id(req), req.body as RollTradeInput), "Rolled to the current setup");
});

export const reconcileTrade = handle(async (req, res) => {
  sendSuccess(res, await trackedTradeService.reconcileTrade(userId(req), id(req)), "Checked against broker positions");
});

export const updateRules = handle(async (req, res) => {
  sendSuccess(res, await trackedTradeService.updateRules(userId(req), id(req), req.body as TradeRulesInput), "Alert rules updated");
});

export const closeTrade = handle(async (req, res) => {
  const reason = typeof req.body?.reason === "string" ? req.body.reason : undefined;
  const trade = await trackedTradeService.closeTrade(userId(req), id(req), reason);
  sendSuccess(res, trackedTradeService.toTradeDto(trade), "Trade closed");
});

export const getPnl = handle(async (req, res) => {
  sendSuccess(res, await trackedTradeService.getPnlDashboard(userId(req)), "P&L dashboard");
});

const IST_DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_REPORT_DAYS = 3 * 366;
const validDay = (value: unknown): value is string => typeof value === "string" && IST_DAY.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);

/**
 * The trading report for the logged-in user. Read-only: it reports recorded activity, never trades.
 *   (none)            today (IST) - the same end-of-day report the scheduled job generates
 *   ?date=YYYY-MM-DD   one past day
 *   ?from=..&to=..     a period, inclusive (up to ~3 years)
 *   ?all=1             everything, from the first trade to today
 */
export const getEodReport = handle(async (req, res) => {
  const { date, from, to, all } = req.query as Record<string, unknown>;
  let report;
  if (all === "1" || all === "true") report = await buildTradingReport(userId(req), "ALL");
  else if (from !== undefined || to !== undefined) {
    if (!validDay(from) || !validDay(to)) throw new BadRequestError("from and to must be YYYY-MM-DD");
    if (from > to) throw new BadRequestError("from must not be after to");
    if ((Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 > MAX_REPORT_DAYS) throw new BadRequestError("A report covers at most 3 years - use all=1 for everything");
    report = await buildTradingReport(userId(req), { from, to });
  } else if (date !== undefined) {
    if (!validDay(date)) throw new BadRequestError("date must be YYYY-MM-DD");
    report = await buildEndOfDayReport(userId(req), date);
  } else report = await buildEndOfDayReport(userId(req));
  sendSuccess(res, { report, markdown: renderEndOfDayMarkdown(report) }, "Trading report");
});

/** ?month=YYYY-MM (IST, default this month): each day's realized P&L, trades closed / bought, and the month's totals. */
export const getEodCalendar = handle(async (req, res) => {
  const month = typeof req.query.month === "string" ? req.query.month : new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }).slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new BadRequestError("month must be YYYY-MM");
  sendSuccess(res, await buildReportCalendar(userId(req), month), "Report calendar");
});

/** What an exit would realize - computed exactly like the real one, nothing saved. */
export const previewExit = handle(async (req, res) => {
  sendSuccess(res, await trackedTradeService.previewExitTrade(userId(req), id(req), req.body as ExitTradeInput), "Exit preview - nothing recorded");
});

/** What an entry would record - nothing saved. */
export const previewEnter = handle(async (req, res) => {
  sendSuccess(res, await trackedTradeService.previewEnterTrade(userId(req), id(req), req.body as EnterTradeInput), "Entry preview - nothing recorded");
});
