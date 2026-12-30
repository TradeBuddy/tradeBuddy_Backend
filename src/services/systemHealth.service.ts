import { monitorEventLoopDelay } from "node:perf_hooks";
import { setSchemaCurrent } from "./schemaState.js";
import { prisma } from "../config/database.js";
import { getFeedFieldReport } from "./feedHealth.service.js";
import * as marketService from "./market.service.js";
import * as upstoxFeed from "../integrations/upstox/upstox.websocket.js";
import { getSafeModePolicy } from "./safeMode.service.js";
import { getFeatureStatuses } from "./featureWeights.service.js";
import { getNewsHealth } from "./news.service.js";
import { getWorldNewsHealth } from "./worldNews.service.js";

/**
 * One place to see whether the system's assumptions hold in production:
 * which broker fields really arrive, whether the schema this code expects is
 * actually migrated, feed state, rejected ticks, safe mode, gated features
 * and the news feed.
 */
const REQUIRED_SCHEMA = [
  { table: "RadarStockSelection", column: "instrumentKeys" },
  { table: "OpportunitySnapshot", column: "expectedNetEdge" },
  { table: "FeatureValidation", column: "verdict" },
  { table: "TrackedTrade", column: "exitPlan" },
  { table: "DailyIv", column: "atmIv" },
  { table: "PredictionChangeLog", column: "trigger" },
  { table: "OpportunitySnapshot", column: "predictionKey" },
  { table: "OpportunitySnapshot", column: "spotAtSettlement" },
  { table: "OpportunitySnapshot", column: "timeframeFits" },
  { table: "StrategyConfig", column: "timeframeProfiles" },
  { table: "User", column: "accountCapital" },
  // Locked-trade monitoring (20261010120000_locked_trade_monitoring).
  { table: "TrackedTrade", column: "tradeState" },
  { table: "TrackedTrade", column: "snapshot" },
  { table: "TrackedTrade", column: "activeLockKey" },
  { table: "User", column: "tradeAlertPrefs" },
  { table: "TradeAlert", column: "severity" },
  { table: "TradeEvent", column: "kind" },
  { table: "WatchlistItem", column: "underlyingSymbol" },
  // Smart position monitoring (20261012120000_smart_position_monitoring).
  { table: "TrackedTrade", column: "lockKind" },
  { table: "TradeAlert", column: "resolvedAt" },
  { table: "WatchlistItem", column: "snapshot" },
];
const REQUIRED_ENUM_VALUES = ["DECAYING", "PAUSED"];

export interface SchemaCheck {
  ok: boolean;
  missing: string[];
  error: string | null;
}

export async function checkSchema(): Promise<SchemaCheck> {
  try {
    const columns = await prisma.$queryRaw<Array<{ table_name: string; column_name: string }>>`
      SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()
    `;
    const present = new Set(columns.map((row) => `${row.table_name}.${row.column_name}`));
    const missing = REQUIRED_SCHEMA.filter(({ table, column }) => !present.has(`${table}.${column}`)).map(({ table, column }) => `${table}.${column}`);

    const enumValues = await prisma.$queryRaw<Array<{ enumlabel: string }>>`
      SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'OpportunityStatus'
    `;
    const labels = new Set(enumValues.map((row) => row.enumlabel));
    for (const value of REQUIRED_ENUM_VALUES) if (!labels.has(value)) missing.push(`OpportunityStatus.${value}`);

    return { ok: missing.length === 0, missing, error: null };
  } catch (error) {
    return { ok: false, missing: [], error: error instanceof Error ? error.message : String(error) };
  }
}

/** Logged once at startup so a missing `prisma migrate deploy` is loud, not a silent write failure later. */
export async function warnIfSchemaOutdated(): Promise<void> {
  const check = await checkSchema();
  setSchemaCurrent(check.ok, check.missing);
}

let schemaTimer: NodeJS.Timeout | null = null;
/** Re-checks every few minutes, so applying migrations resumes the paused writes without a restart. */
export function startSchemaWatch(intervalMs = 5 * 60_000): void {
  if (schemaTimer) return;
  schemaTimer = setInterval(() => void warnIfSchemaOutdated(), intervalMs);
}
export function stopSchemaWatch(): void {
  if (schemaTimer) clearInterval(schemaTimer);
  schemaTimer = null;
}

/** Event-loop delay: how long ready work waits - when the radar/auto-pilot hog the loop, feed frames queue behind them. */
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();

/** Event-loop delay since the previous read (ms), then reset. */
function readLoopDelay(): { meanMs: number; p99Ms: number; maxMs: number } {
  const ms = (ns: number) => Math.round(ns / 1e6);
  const out = { meanMs: ms(loopDelay.mean || 0), p99Ms: ms(loopDelay.percentile(99) || 0), maxMs: ms(loopDelay.max || 0) };
  loopDelay.reset();
  return out;
}

export async function getSystemHealth() {
  const feed = marketService.getFeedStatus();
  return {
    schema: await checkSchema().then((check) => {
      setSchemaCurrent(check.ok, check.missing);
      return check;
    }),
    feed: {
      connected: feed.connected,
      since: feed.since.toISOString(),
      disconnectsLast10Min: marketService.getRecentDisconnectCount(10 * 60_000),
      rejectedTicks: marketService.getRejectedTickCounts(),
      // Silence while "open" = stalled; subscriptions vs the cap.
      upstox: upstoxFeed.getFeedDiagnostics(),
      subscriptions: marketService.getSubscriptionStats(),
      counters: marketService.getTickCounters(),
      // Receive time minus the feed's timestamp over the last minute; near UNDERLYING_MAX_AGE_MS = prices read stale.
      lag: marketService.getFeedLag(),
    },
    eventLoopDelay: readLoopDelay(),
    feedFields: getFeedFieldReport(),
    news: getNewsHealth(),
    worldNews: getWorldNewsHealth(),
    safeMode: getSafeModePolicy(),
    gatedFeatures: getFeatureStatuses(),
  };
}
