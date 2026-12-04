import type { Prisma } from "@prisma/client";
import { AppError, ConflictError, NotFoundError } from "../utils/errors.js";
import { env } from "../config/env.js";
import { isSchemaCurrent } from "./schemaState.js";
import * as watchlistRepository from "../repositories/watchlist.repository.js";
import * as radarService from "./radar.service.js";
import * as marketService from "./market.service.js";
import { keyForUnderlyingSymbol } from "./instrumentRegistry.js";
import { getLatestPrediction } from "./predictionCache.js";
import type { RadarSummaryDto } from "../models/radar.model.js";

/**
 * A watchlist follows an underlying (or one strategy on it) on the live
 * Radar without freezing any legs - unlike a lock. Each item keeps what the
 * radar said when it was added, so the list shows how it changed since:
 * price, best setup, model fit, grade and the prediction. Nothing is
 * invented when the radar says nothing.
 */

/** WATCHLIST_MAX_ITEMS; 0 = unlimited. */
const MAX_ITEMS = env.autoPilot.maxWatchlistItems > 0 ? env.autoPilot.maxWatchlistItems : Number.POSITIVE_INFINITY;
const PREDICTION_MAX_AGE_MS = 15 * 60_000;

const requireSchema = () => {
  if (!isSchemaCurrent()) throw new AppError("The watchlist is unavailable until the database migrations are applied", 503, "SCHEMA_OUTDATED");
};

export interface WatchView {
  at: string;
  spot: number | null;
  setup: { strategy: string; label: string; status: string; score: number; grade: string | null } | null;
  prediction: { direction: string; directionConfidence: number } | null;
}

/** What the radar says about this underlying (and strategy, if one is followed) right now. */
export function currentView(symbol: string, strategy: string, summary: RadarSummaryDto | null, now = Date.now()): WatchView {
  const matches = (summary?.topOpportunities ?? []).filter((opp) => opp.underlyingSymbol === symbol && (!strategy || opp.strategy === strategy));
  const best = matches.sort((a, b) => b.confidenceScore - a.confidenceScore)[0] ?? null;
  const key = keyForUnderlyingSymbol(symbol);
  const tick = key ? marketService.getCurrentTick(key) : undefined;
  const prediction = getLatestPrediction(symbol, PREDICTION_MAX_AGE_MS, now);
  return {
    at: new Date(now).toISOString(),
    spot: tick && tick.ltp > 0 ? tick.ltp : null,
    setup: best ? { strategy: best.strategy, label: best.strategyLabel, status: best.status, score: Math.round(best.confidenceScore - (best.scoreBreakdown?.riskLevelAdjustment ?? 0)), grade: best.grade?.level ?? null } : null,
    prediction: prediction ? { direction: prediction.direction, directionConfidence: prediction.directionConfidence } : null,
  };
}

const word = (value: string) => value.charAt(0) + value.slice(1).toLowerCase();
const direction = (value: string) => ({ UP: "Bullish", DOWN: "Bearish", NEUTRAL: "Sideways", UNCERTAIN: "Uncertain" })[value] ?? word(value);

/** Plain-language changes since the item was added. */
export function changesSince(then: WatchView | null, now: WatchView): string[] {
  if (!then) return ["Added before change tracking - changes are shown from now on."];
  const changes: string[] = [];
  if (then.spot !== null && now.spot !== null && then.spot > 0) {
    const move = ((now.spot - then.spot) / then.spot) * 100;
    if (Math.abs(move) >= 0.1) changes.push(`Price ${move > 0 ? "up" : "down"} ${Math.abs(move).toFixed(2)}% (${then.spot} -> ${now.spot})`);
  }
  if (!then.setup && now.setup) changes.push(`New setup: ${now.setup.label} (${word(now.setup.status)})`);
  else if (then.setup && !now.setup) changes.push(`${then.setup.label} no longer qualifies`);
  else if (then.setup && now.setup) {
    if (then.setup.strategy !== now.setup.strategy) changes.push(`Best setup changed: ${then.setup.label} -> ${now.setup.label}`);
    if (then.setup.status !== now.setup.status) changes.push(`Status ${word(then.setup.status)} -> ${word(now.setup.status)}`);
    if (Math.abs(now.setup.score - then.setup.score) >= 3) changes.push(`Model fit ${then.setup.score} -> ${now.setup.score}`);
    if (then.setup.grade && now.setup.grade && then.setup.grade !== now.setup.grade) changes.push(`Grade ${word(then.setup.grade)} -> ${word(now.setup.grade)}`);
  }
  if (then.prediction && now.prediction && then.prediction.direction !== now.prediction.direction) changes.push(`Prediction ${direction(then.prediction.direction)} -> ${direction(now.prediction.direction)}`);
  return changes.length ? changes : ["No material change since added."];
}

export async function list(userId: string) {
  requireSchema();
  const items = await watchlistRepository.listForUser(userId);
  const summary = radarService.peekRadarSummary();
  return items.map((item) => {
    const now = currentView(item.underlyingSymbol, item.strategy, summary);
    const then = (item.snapshot as unknown as (WatchView & Partial<AutoWatchMark>) | null) ?? null;
    const decision = summary?.symbolDecisions?.find((row) => row.underlyingSymbol === item.underlyingSymbol) ?? null;
    const best = now.setup ? summary!.topOpportunities.find((opp) => opp.underlyingSymbol === item.underlyingSymbol && opp.strategy === now.setup!.strategy) ?? null : null;
    return {
      id: item.id,
      underlyingSymbol: item.underlyingSymbol,
      strategy: item.strategy || null,
      createdAt: item.createdAt.toISOString(),
      /** AUTO_PILOT: auto-pilot added it and buys it when it turns READY; USER: the user's own. */
      addedBy: then?.addedBy === "AUTO_PILOT" ? ("AUTO_PILOT" as const) : ("USER" as const),
      autoPilotReason: then?.addedBy === "AUTO_PILOT" ? (then.reason ?? null) : null,
      // The legs and entry come along so the watchlist can offer Buy on the live setup, same as a locked one.
      radar: best ? { strategy: best.strategy, strategyLabel: best.strategyLabel, status: best.status, score: best.confidenceScore, lastRecalculated: best.lastRecalculated, grade: best.grade?.level ?? null, legs: best.legs, entryPerUnit: best.exitPlan?.entryPerUnit ?? null, maxLoss: best.maxLoss } : null,
      note: best ? null : decision ? `No qualifying setup right now: ${decision.reason}` : summary ? "No qualifying setup right now." : "Radar has not scanned yet.",
      dataStatus: summary?.dataStatus ?? null,
      then,
      now,
      changes: changesSince(then, now),
      newSetup: !then?.setup && !!now.setup,
    };
  });
}

export async function add(userId: string, symbol: string, strategy?: string) {
  requireSchema();
  if ((await watchlistRepository.countForUser(userId)) >= MAX_ITEMS) throw new ConflictError(`Watchlist is limited to ${MAX_ITEMS} items`);
  const upper = symbol.toUpperCase();
  const baseline = currentView(upper, strategy ?? "", radarService.peekRadarSummary());
  const item = await watchlistRepository.add(userId, upper, strategy ?? "", baseline as unknown as Prisma.InputJsonValue);
  return { id: item.id, underlyingSymbol: item.underlyingSymbol, strategy: item.strategy || null, createdAt: item.createdAt.toISOString() };
}

/** Marks a watchlist item auto-pilot added (stored in its snapshot - the user's own items carry no marker). */
export interface AutoWatchMark {
  addedBy: "AUTO_PILOT";
  /** Why auto-pilot is watching it, shown on the item. */
  reason: string;
}

/**
 * Auto-pilot follows a setup it would buy once it turns READY (autoPilot.service.ts). Returns the new item's id, or
 * null when the user already watches it (their item is left as theirs) or the list is full.
 */
export async function addForAutoPilot(userId: string, symbol: string, strategy: string, reason: string): Promise<string | null> {
  requireSchema();
  const upper = symbol.toUpperCase();
  const existing = (await watchlistRepository.listForUser(userId)).find((item) => item.underlyingSymbol === upper && item.strategy === strategy);
  if (existing) return null;
  if ((await watchlistRepository.countForUser(userId)) >= MAX_ITEMS) return null;
  const baseline = { ...currentView(upper, strategy, radarService.peekRadarSummary()), addedBy: "AUTO_PILOT", reason } satisfies WatchView & AutoWatchMark;
  const item = await watchlistRepository.add(userId, upper, strategy, baseline as unknown as Prisma.InputJsonValue);
  return item.id;
}

/** Removes an item auto-pilot added (never the user's own - the caller passes only ids it recorded). */
export async function removeForAutoPilot(userId: string, id: string): Promise<void> {
  await watchlistRepository.removeForUser(userId, id);
}

export async function remove(userId: string, id: string) {
  requireSchema();
  const removed = await watchlistRepository.removeForUser(userId, id);
  if (removed === 0) throw new NotFoundError("Watchlist item not found");
  return { removed: true };
}
