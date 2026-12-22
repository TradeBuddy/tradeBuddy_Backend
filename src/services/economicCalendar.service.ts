import axios from "axios";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import type { CreateMarketEventInput, EventRiskLevel, MarketEventCategory } from "../models/marketEvent.model.js";
import * as marketEventRepository from "../repositories/marketEvent.repository.js";
import { describeImpact, finalRiskLevel, measureEventImpacts } from "./eventImpact.service.js";

interface PublicCalendarEvent {
  date?: string; country?: string; title?: string; indicator?: string;
  importance?: number; source?: string; source_url?: string;
}
interface PublicCalendarResponse { result?: PublicCalendarEvent[] }
const INDIA_MARKETS = ["MARKET", "NIFTY", "BANKNIFTY", "FINNIFTY", "SENSEX"];
const GLOBAL_MARKETS = ["MARKET", "NIFTY", "BANKNIFTY", "SENSEX"];

function countryCode(country?: string): string {
  const value = (country ?? "").trim().toUpperCase();
  if (value === "INDIA") return "IN";
  if (value === "UNITED STATES" || value === "USA") return "US";
  return value;
}

// A generic public economic calendar (macro data releases, central-bank
// decisions) structurally never carries some of PRD §14's India categories
// - corporate results and SEBI/NSE/BSE operational announcements are
// company/exchange-specific, not macro-calendar events, so they stay
// admin-manual-entry-only (see marketEvent.routes.ts's POST /market-events)
// regardless of how thorough this classifier gets. Elections and
// geopolitical events occasionally do appear on a general calendar, so
// they're worth matching when they do.
function classify(event: PublicCalendarEvent): MarketEventCategory {
  const name = (event.title ?? event.indicator ?? "").toLowerCase();
  const country = countryCode(event.country);
  if (/union budget|annual budget|\bbudget\b/.test(name) && country === "IN") return "UNION_BUDGET";
  if (/general election|assembly election|\belection\b|poll results|by-election/.test(name)) return "ELECTIONS";
  if (/interest rate|repo rate|monetary policy|rbi/.test(name)) return country === "US" ? "US_FED" : "RBI_POLICY";
  if (/consumer price|\bcpi\b|inflation/.test(name)) return country === "US" ? "US_CPI" : "INFLATION_DATA";
  if (/gross domestic product|\bgdp\b/.test(name)) return "GDP";
  if (/industrial production|\biip\b/.test(name)) return "IIP";
  if (/nonfarm|non-farm|unemployment|employment|jobless/.test(name) && country === "US") return "US_EMPLOYMENT";
  if (/crude oil|oil inventories/.test(name)) return "CRUDE_OIL";
  if (/european central bank|\becb\b|bank of japan|\bboj\b|bank of england|\bboe\b|people'?s bank of china|\bpboc\b/.test(name)) {
    return "CENTRAL_BANK_OTHER";
  }
  if (/war\b|military conflict|invasion|ceasefire|sanctions?\b|geopolitical/.test(name)) return "GEOPOLITICAL";
  return "OTHER";
}

function riskLevel(importance?: number): EventRiskLevel {
  return importance === 1 ? "HIGH" : importance === 0 ? "MEDIUM" : "LOW";
}

/**
 * US releases that actually move Indian markets. The calendar's "importance 1" covers many more (ISM PMI, retail sales,
 * sentiment surveys...), and a HIGH event holds every new non-volatility setup at WATCH from 15:00 the session before:
 * on 2 Nov the US ISM Manufacturing PMI (19:30 IST, after NSE's close) held all 13 radar setups at WATCH the whole
 * day. Any other high-importance US release is kept as MEDIUM - still event risk, no longer a full-day freeze.
 */
const US_HIGH_IMPACT: ReadonlySet<MarketEventCategory> = new Set(["US_FED", "US_CPI", "US_EMPLOYMENT", "GDP", "CENTRAL_BANK_OTHER", "GEOPOLITICAL", "CRUDE_OIL"]);

export function mapCalendarEvent(event: PublicCalendarEvent): CreateMarketEventInput | null {
  const title = event.title ?? event.indicator;
  if (!event.date || !title || !event.country) return null;
  const country = countryCode(event.country);
  const risk = riskLevel(event.importance);
  const category = classify(event);
  // India and (high-impact) US events always pass; a HIGH-importance
  // geopolitical or crude-oil event clears the filter regardless of which
  // country the feed tagged it under - PRD §14's "major geopolitical
  // developments" and "crude oil events" are explicitly global inputs, not
  // India/US-specific ones, and a Middle East conflict rarely carries an
  // "India" or "US" country tag on a public calendar.
  const isGloballyRelevant = risk === "HIGH" && (category === "GEOPOLITICAL" || category === "CRUDE_OIL");
  if (country !== "IN" && !(country === "US" && risk === "HIGH") && !isGloballyRelevant) return null;
  const startDate = new Date(event.date);
  if (Number.isNaN(startDate.getTime())) return null;
  const effectiveRisk: EventRiskLevel = country === "US" && risk === "HIGH" && !US_HIGH_IMPACT.has(category) ? "MEDIUM" : risk;
  const endDate = new Date(startDate.getTime() + 60 * 60 * 1000);
  return {
    name: `${country === "IN" ? "India" : country === "US" ? "US" : country}: ${title}`,
    category, startDate: startDate.toISOString(), endDate: endDate.toISOString(), riskLevel: effectiveRisk,
    marketsAffected: country === "IN" ? INDIA_MARKETS : GLOBAL_MARKETS,
    description: `${marketEventRepository.IMPORTED_DESCRIPTION_PREFIX} Source: ${event.source ?? "not supplied"}${event.source_url ? ` (${event.source_url})` : ""}.`,
  };
}

/** Past events are backfilled once, then only the window ahead is refreshed. */
let historyBackfilled = false;

/** Days of the recent past re-read when the history is already stored - covers a server outage of up to a week. */
export const RECENT_REFRESH_DAYS = 7;

/**
 * Where a sync starts. The full lookback only when the database doesn't hold it yet: re-importing two years (thousands
 * of upserts) on every restart held the 1-vCPU server's database for minutes each time (22 Dec 2026). Pure.
 */
export function calendarSyncFrom(now: Date, state: { backfilledThisProcess: boolean; historyStored: boolean }, lookBackDays: number): Date {
  if (state.backfilledThisProcess) return now;
  const days = state.historyStored ? Math.min(RECENT_REFRESH_DAYS, lookBackDays) : lookBackDays;
  return new Date(now.getTime() - days * 86_400_000);
}

export async function syncEconomicCalendar(): Promise<number> {
  const now = new Date();
  const lookBackDays = env.economicCalendar.lookBackDays;
  // History counts as stored when an imported event sits near the far end of the lookback (a week of slack).
  const historyStored = !historyBackfilled
    && await marketEventRepository.hasImportedBefore(new Date(now.getTime() - Math.max(0, lookBackDays - RECENT_REFRESH_DAYS) * 86_400_000));
  const from = calendarSyncFrom(now, { backfilledThisProcess: historyBackfilled, historyStored }, lookBackDays);
  const to = new Date(now.getTime() + env.economicCalendar.lookAheadDays * 86_400_000);
  const date = (value: Date) => value.toISOString().slice(0, 10);
  const rawEvents: PublicCalendarEvent[] = [];
  for (let cursor = from; cursor < to;) {
    const chunkEnd = new Date(Math.min(to.getTime(), cursor.getTime() + 30 * 86_400_000));
    try {
      const response = await axios.get<PublicCalendarResponse>(`${env.economicCalendar.apiBaseUrl}/events`, {
        params: { from: cursor.toISOString(), to: chunkEnd.toISOString(), countries: "IN,US" },
        headers: { Accept: "application/json", Origin: "https://www.tradingview.com", Referer: "https://www.tradingview.com/", "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36" },
        timeout: 30_000,
      });
      if (!Array.isArray(response.data?.result)) throw new Error("invalid response");
      rawEvents.push(...response.data.result);
    } catch (error) {
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      throw new Error(`Public economic-calendar request failed${status ? ` (HTTP ${status})` : ""}`);
    }
    cursor = new Date(chunkEnd.getTime() + 1);
  }
  await marketEventRepository.deleteExamples();
  const events = rawEvents.map(mapCalendarEvent).filter((item): item is CreateMarketEventInput => item !== null);
  // Rate upcoming events by what their past occurrences actually did to NIFTY (eventImpact.service.ts); the
  // calendar's flag (and the US list in mapCalendarEvent) stands only where there isn't enough history.
  const upcoming = events.filter((item) => new Date(item.startDate).getTime() > now.getTime());
  const impacts = await measureEventImpacts(upcoming.map((item) => item.name), now);
  for (const item of upcoming) {
    const measured = impacts.get(item.name) ?? null;
    const level = finalRiskLevel(item.riskLevel, item.category, measured);
    if (measured) item.description = `${item.description} ${describeImpact(measured)}${level !== measured.level ? ` Kept at ${level}: structural risk.` : ""}`;
    item.riskLevel = level;
  }
  // Batched - a two-year backfill is thousands of rows, too many for one burst on the connection pool.
  for (let i = 0; i < events.length; i += 50) await Promise.all(events.slice(i, i + 50).map((item) => marketEventRepository.upsertImported(item)));
  // Drop imported rows the calendar no longer lists in this window (an event it re-timed) - never on an empty answer.
  const removed = events.length > 0 ? await marketEventRepository.deleteImportedMissing(from, to, events) : 0;
  if (removed > 0) logger.info({ removed }, "Removed imported market events the calendar no longer lists");
  historyBackfilled = true;
  logger.info({ count: events.length, from: date(from), to: date(to) }, "Economic calendar synchronized");
  return events.length;
}

/** Test hook. */
export function resetCalendarBackfill(): void {
  historyBackfilled = false;
}
