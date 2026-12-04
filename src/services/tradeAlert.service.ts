import type { TradeAlert } from "@prisma/client";
import { logger } from "../utils/logger.js";
import { AppError, NotFoundError, UnauthorizedError } from "../utils/errors.js";
import { isSchemaCurrent } from "./schemaState.js";
import * as tradeAlertRepository from "../repositories/tradeAlert.repository.js";
import * as userRepository from "../repositories/user.repository.js";
import { ADVISORY_RULES, IDEA_NOTIFY_RULES, alertDelivery, alertPrefsFor, type AlertPrefs } from "./lockedTradeRules.js";
import { deliverExternally, type ChannelDeps, type DeliveryResult } from "./alertChannels.service.js";
import { env } from "../config/env.js";
import type { AlertPrefsInput, ListAlertsQuery } from "../models/trackedTrade.model.js";

/**
 * Locked-trade notifications: persisted first, then pushed live to the
 * owner's open sessions only. A client that was offline picks everything up
 * from the REST list on reconnect - the push is a fast path, never the only
 * copy. Only in-app delivery exists; `deliveredAt` is set only when a push
 * actually reached an open session, and nothing claims email/push delivery.
 */

export interface TradeAlertDto {
  id: string;
  tradeId: string;
  rule: string;
  severity: "INFO" | "WARNING" | "HIGH" | "CRITICAL";
  underlyingSymbol: string;
  strategy: string;
  title: string;
  message: string;
  previousState: string | null;
  newState: string | null;
  reasons: string[];
  values: Record<string, { original: number | string | null; current: number | string | null }>;
  strategyValue: number | null;
  pnl: number | null;
  pnlKind: "SIMULATED" | "ESTIMATED" | null;
  dataTimestamp: string | null;
  suggestedAction: string;
  createdAt: string;
  deliveredAt: string | null;
  readAt: string | null;
  acknowledgedAt: string | null;
  dismissedAt: string | null;
  snoozedUntil: string | null;
  /** HOLD, EXIT, REVIEW_EXIT, COMPARE_ALTERNATIVES, RISK_WARNING, EXPIRY_WARNING, INVALIDATED, NO_DATA. */
  recommendation: string | null;
  /** When the condition cleared - null while it still holds. */
  resolvedAt: string | null;
  /** IDEA / ENTERED / EXITED of the trade - so "Mark as exited" is only offered for a real position. */
  tradeState: string | null;
  lockKind: string | null;
  link: string;
  /** Pops up only for a position you bought, and only when it calls for an action. */
  popup: boolean;
  /** Counts as a notification (badge, external channels): a bought position's action alerts, a watchlist setup's important ones. */
  notify: boolean;
}

export function toAlertDto(row: TradeAlert & { trackedTrade?: { tradeState: string; lockKind: string } | null }): TradeAlertDto {
  const iso = (value: Date | null) => (value ? value.toISOString() : null);
  return {
    id: row.id,
    tradeId: row.trackedTradeId,
    rule: row.rule,
    severity: row.severity as TradeAlertDto["severity"],
    underlyingSymbol: row.underlyingSymbol,
    strategy: row.strategy,
    title: row.title,
    message: row.message,
    previousState: row.previousState,
    newState: row.newState,
    reasons: Array.isArray(row.reasons) ? (row.reasons as string[]) : [],
    values: (row.values ?? {}) as TradeAlertDto["values"],
    strategyValue: row.strategyValue,
    pnl: row.pnl,
    pnlKind: row.pnlKind as TradeAlertDto["pnlKind"],
    dataTimestamp: iso(row.dataTimestamp),
    suggestedAction: row.suggestedAction,
    createdAt: row.createdAt.toISOString(),
    deliveredAt: iso(row.deliveredAt),
    readAt: iso(row.readAt),
    acknowledgedAt: iso(row.acknowledgedAt),
    dismissedAt: iso(row.dismissedAt),
    snoozedUntil: iso(row.snoozedUntil),
    recommendation: row.recommendation ?? null,
    resolvedAt: iso(row.resolvedAt),
    tradeState: row.trackedTrade?.tradeState ?? null,
    lockKind: row.trackedTrade?.lockKind ?? null,
    link: `/trades/${row.trackedTradeId}`,
    ...alertDelivery(row.rule, row.severity, row.trackedTrade?.tradeState),
  };
}

/** Sends one message to every open session of ONE user; returns how many sessions got it. */
export type UserPusher = (userId: string, payload: { type: "trade-alert"; data: TradeAlertDto }) => number;
let pusher: UserPusher | null = null;

/** Wired by radar.gateway.ts - kept as an injection point so services never import the websocket layer. */
export function setTradeAlertPusher(next: UserPusher | null): void {
  pusher = next;
}

const latency = { lastMs: null as number | null, maxMs: 0, delivered: 0, undelivered: 0 };
export function deliveryStats() {
  return { ...latency };
}

export async function deliver(alerts: Array<TradeAlert & { trackedTrade?: { tradeState: string; lockKind: string } | null }>, now = new Date()): Promise<void> {
  if (alerts.length === 0) return;
  const delivered: string[] = [];
  for (const alert of alerts) {
    let sessions = 0;
    try {
      sessions = pusher ? pusher(alert.userId, { type: "trade-alert", data: toAlertDto(alert) }) : 0;
    } catch (error) {
      logger.warn({ error, alertId: alert.id }, "Trade alert push failed - it stays in the user's alert list");
    }
    if (sessions > 0) {
      delivered.push(alert.id);
      latency.delivered++;
    } else {
      latency.undelivered++;
    }
    // Alert latency: data time -> push time. The monitor logs a warning when this grows.
    if (alert.dataTimestamp) {
      const ms = now.getTime() - alert.dataTimestamp.getTime();
      latency.lastMs = ms;
      latency.maxMs = Math.max(latency.maxMs, ms);
    }
  }
  try {
    await tradeAlertRepository.markDelivered(delivered, now);
  } catch (error) {
    logger.warn({ error }, "Could not record trade alert delivery");
  }
}

/** Real network, clock and timers for the external channels. */
export const channelDeps = (): ChannelDeps => ({
  fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(8_000) }),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  telegramBotToken: env.notifications.telegramBotToken,
  frontendUrl: env.frontendUrl,
});

/** Sends a test message to the user's configured external channels - so a wrong chat id or URL shows up before a real alert. */
export async function testChannels(userId: string): Promise<{ results: DeliveryResult[]; note: string }> {
  const { prefs } = await getPrefs(userId);
  const now = new Date().toISOString();
  const results = await deliverExternally(
    [{ id: `test-${Date.now()}`, severity: "CRITICAL", title: "TradeBuddy test alert", message: "If you can read this, this channel works.", suggestedAction: "Nothing - this is a test.", link: "/trades", createdAt: now, dataTimestamp: null, recommendation: null }],
    { ...prefs.channels, externalMinSeverity: "INFO" },
    channelDeps()
  );
  const note = results.length ? "" : env.notifications.telegramBotToken ? "No external channel is set - add a Telegram chat id or a webhook URL." : "No external channel is set. (Telegram also needs TELEGRAM_BOT_TOKEN on the server.)";
  return { results, note };
}

class SchemaOutdatedError extends AppError {
  constructor() {
    super("Trade alerts are unavailable until the database migrations are applied", 503, "SCHEMA_OUTDATED");
  }
}

export async function list(userId: string, query: ListAlertsQuery) {
  if (!isSchemaCurrent()) throw new SchemaOutdatedError();
  const { items, total } = await tradeAlertRepository.listForUser(userId, {
    unreadOnly: query.unreadOnly,
    since: query.since ? new Date(query.since) : undefined,
    skip: (query.page - 1) * query.pageSize,
    take: query.pageSize,
  });
  return { items: items.map(toAlertDto), total, page: query.page, pageSize: query.pageSize, unread: await tradeAlertRepository.unreadCount(userId) };
}

/** `unread` = everything unread (the list); `actionable` = what deserves a red badge - open alerts that call for an action. */
export async function unreadCount(userId: string): Promise<{ unread: number; actionable: number }> {
  if (!isSchemaCurrent()) return { unread: 0, actionable: 0 };
  const [unread, actionable] = await Promise.all([tradeAlertRepository.unreadCount(userId), tradeAlertRepository.unreadActionableCount(userId, [...ADVISORY_RULES], [...IDEA_NOTIFY_RULES])]);
  return { unread, actionable };
}

async function change(userId: string, id: string, data: Parameters<typeof tradeAlertRepository.updateForUser>[2]): Promise<TradeAlertDto> {
  if (!isSchemaCurrent()) throw new SchemaOutdatedError();
  const count = await tradeAlertRepository.updateForUser(userId, id, data);
  if (count === 0) throw new NotFoundError("Alert not found");
  const row = await tradeAlertRepository.findForUser(userId, id);
  if (!row) throw new NotFoundError("Alert not found");
  return toAlertDto(row);
}

export function markRead(userId: string, id: string, now = new Date()) {
  return change(userId, id, { readAt: now });
}
export function acknowledge(userId: string, id: string, now = new Date()) {
  return change(userId, id, { acknowledgedAt: now, readAt: now, snoozedUntil: null });
}
export function dismiss(userId: string, id: string, now = new Date()) {
  return change(userId, id, { dismissedAt: now, readAt: now, snoozedUntil: null });
}
/** Hides the popup until then; it stays unread so it comes back. */
export function snooze(userId: string, id: string, minutes: number, now = new Date()) {
  return change(userId, id, { snoozedUntil: new Date(now.getTime() + minutes * 60_000) });
}
export async function readAll(userId: string, now = new Date()) {
  return { updated: await tradeAlertRepository.markAllRead(userId, now) };
}

export async function getPrefs(userId: string): Promise<{ prefs: AlertPrefs; defaults: AlertPrefs; riskLevel: string; overrides: Partial<AlertPrefs> }> {
  if (!isSchemaCurrent()) throw new SchemaOutdatedError();
  const user = await userRepository.findById(userId);
  if (!user) throw new UnauthorizedError("User not found");
  const overrides = (user.tradeAlertPrefs ?? {}) as Partial<AlertPrefs>;
  return { prefs: alertPrefsFor(user.riskLevel, overrides), defaults: alertPrefsFor(user.riskLevel), riskLevel: user.riskLevel, overrides };
}

export async function updatePrefs(userId: string, input: AlertPrefsInput | { reset: true }) {
  const user = await userRepository.findById(userId);
  if (!user) throw new UnauthorizedError("User not found");
  if ("reset" in input) {
    // Alert defaults must not clear the user's auto-trading choice or managed positions.
    const stored = (user.tradeAlertPrefs ?? {}) as Record<string, unknown>;
    const autoPilot = Object.fromEntries(Object.entries(stored).filter(([key]) =>
      ["autoPilotEnabled", "autoPilotMode", "autoPilotMaxPositions", "autoPilotTradeIds", "autoPilotBlocked", "autoPilotExperiments", "radarSignalAlerts"].includes(key)
    ));
    await userRepository.updateTradeAlertPrefs(userId, Object.keys(autoPilot).length ? autoPilot : null);
  } else {
    await userRepository.patchTradeAlertPrefs(userId, input);
  }
  return getPrefs(userId);
}
