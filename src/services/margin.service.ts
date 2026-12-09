/**
 * Broker margin verification service (V2.2 Section 9).
 *
 * Uses Upstox `/charges/margin` and `/user/get-funds-and-margin` when a broker session is connected
 * and reachable. If actual broker margin cannot be verified, live execution eligibility is marked
 * `UNAVAILABLE` instead of silently passing an estimate as live-verified; historical / paper-mode
 * estimates are always returned with `source: "ESTIMATED"` and an explicit estimate label.
 */
import * as connectionService from "./connection.service.js";
import * as upstoxService from "../integrations/upstox/upstox.service.js";
import type { UpstoxMarginInstrument } from "../integrations/upstox/upstox.client.js";
import { logger } from "../utils/logger.js";

export type MarginSource = "UPSTOX_API" | "ESTIMATED" | "UNAVAILABLE";

export interface LiveMarginCheckResult {
  source: MarginSource;
  verified: boolean;
  executable: boolean;
  label: string;
  requiredMargin: number | null;
  spanMargin: number | null;
  exposureMargin: number | null;
  availableCash: number | null;
  availableMargin: number | null;
  existingBlockedMargin: number | null;
  plannedStopRisk: number | null;
  portfolioExposure: number | null;
  reasons: string[];
}

export async function verifyLiveMargin(
  userId: string,
  legs: UpstoxMarginInstrument[],
  opts: {
    plannedStopRisk?: number | null;
    portfolioExposure?: number | null;
    historicalEstimate?: number | null;
    additionalExpiryMargin?: number | null;
  } = {}
): Promise<LiveMarginCheckResult> {
  const plannedStopRisk = opts.plannedStopRisk ?? null;
  const portfolioExposure = opts.portfolioExposure ?? null;
  const estimate = opts.historicalEstimate ?? null;

  if (!legs.length) {
    return {
      source: "UNAVAILABLE",
      verified: false,
      executable: false,
      label: "No order legs supplied for margin check",
      requiredMargin: null,
      spanMargin: null,
      exposureMargin: null,
      availableCash: null,
      availableMargin: null,
      existingBlockedMargin: null,
      plannedStopRisk,
      portfolioExposure,
      reasons: ["No instruments supplied for broker margin check"],
    };
  }

  let accessToken: string;
  try {
    accessToken = await connectionService.getAccessToken(userId);
  } catch {
    return {
      source: estimate !== null ? "ESTIMATED" : "UNAVAILABLE",
      verified: false,
      executable: false,
      label: estimate !== null ? "Estimated margin (broker disconnected — live execution unavailable)" : "Actual broker margin unavailable (broker disconnected)",
      requiredMargin: estimate,
      spanMargin: null,
      exposureMargin: null,
      availableCash: null,
      availableMargin: null,
      existingBlockedMargin: null,
      plannedStopRisk,
      portfolioExposure,
      reasons: ["Broker connection unavailable — actual live margin could not be verified"],
    };
  }

  try {
    const [funds, marginResp] = await Promise.all([
      upstoxService.fetchFunds(accessToken),
      upstoxService.fetchMargin(legs, accessToken),
    ]);
    const legMargins = marginResp.data?.margins ?? [];
    const rawRequired = marginResp.data?.final_margin
      ?? marginResp.data?.required_margin
      ?? (legMargins.length ? legMargins.reduce((s, m) => s + (m.total_margin ?? 0), 0) : undefined);

    if (typeof rawRequired !== "number" || !Number.isFinite(rawRequired) || rawRequired <= 0) {
      return {
        source: estimate !== null ? "ESTIMATED" : "UNAVAILABLE",
        verified: false,
        executable: false,
        label: estimate !== null ? "Estimated margin (Upstox margin response incomplete — live execution unavailable)" : "Actual broker margin unavailable",
        requiredMargin: estimate,
        spanMargin: null,
        exposureMargin: null,
        availableCash: funds.availableMargin,
        availableMargin: funds.availableMargin,
        existingBlockedMargin: funds.usedMargin,
        plannedStopRisk,
        portfolioExposure,
        reasons: ["Upstox /charges/margin did not return a valid positive margin requirement"],
      };
    }

    const totalRequired = rawRequired + Math.max(0, opts.additionalExpiryMargin ?? 0);
    const spanMargin = legMargins.reduce((s, m) => s + (m.span_margin ?? 0), 0) || null;
    const exposureMargin = legMargins.reduce((s, m) => s + (m.exposure_margin ?? 0), 0) || null;
    const reasons: string[] = [];
    if (funds.availableMargin < totalRequired) {
      reasons.push(`Needs ₹${Math.round(totalRequired)} broker margin (inc. expiry buffer) but only ₹${Math.round(funds.availableMargin)} is available`);
    }
    return {
      source: "UPSTOX_API",
      verified: true,
      executable: reasons.length === 0,
      label: "Verified via Upstox /charges/margin",
      requiredMargin: Math.round(totalRequired * 100) / 100,
      spanMargin,
      exposureMargin,
      availableCash: funds.availableMargin,
      availableMargin: funds.availableMargin,
      existingBlockedMargin: funds.usedMargin,
      plannedStopRisk,
      portfolioExposure,
      reasons,
    };
  } catch (error) {
    logger.warn({ error, userId }, "Upstox /charges/margin lookup failed — marking live margin unavailable");
    return {
      source: estimate !== null ? "ESTIMATED" : "UNAVAILABLE",
      verified: false,
      executable: false,
      label: estimate !== null ? "Estimated margin (Upstox API failed — live execution unavailable)" : "Actual broker margin unavailable",
      requiredMargin: estimate,
      spanMargin: null,
      exposureMargin: null,
      availableCash: null,
      availableMargin: null,
      existingBlockedMargin: null,
      plannedStopRisk,
      portfolioExposure,
      reasons: ["Upstox margin API call failed — live execution eligibility unavailable"],
    };
  }
}

export function buildEstimatedMarginNote(estimatedMargin: number, pctLabel: string): string {
  return `ESTIMATED margin ₹${Math.round(estimatedMargin)} (${pctLabel}) — not broker-verified`;
}
