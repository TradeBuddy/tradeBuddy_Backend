import type { Prisma } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { BadRequestError } from "../utils/errors.js";

/**
 * Gated signal features (absolute requirements #3, #4, #26, #27): inputs
 * whose market interpretation is conventional but unproven. Each one's live
 * weight is 0 - shown as information, never moving direction, sentiment or
 * score - until an out-of-sample validation run returns KEEP for it AND an
 * admin applies that verdict. A later DROP verdict revokes it automatically.
 */
export const OI_FEATURES = ["OI_STATE", "OI_FLOW", "PCR", "OI_MIGRATION"] as const;
export type OiFeature = (typeof OI_FEATURES)[number];
/** TA_INDICATORS: the TradingView-default indicator read (indicatorRead.ts) - validated by indicatorValidation.service.ts. */
export const GATED_FEATURES = [...OI_FEATURES, "TA_INDICATORS"] as const;
export type GatedFeature = (typeof GATED_FEATURES)[number];

export interface FeatureStatus {
  feature: GatedFeature;
  weight: number;
  verdict: "KEEP" | "DROP" | "INSUFFICIENT" | "UNTESTED";
  validatedAt: string | null;
  appliedBy: string | null;
}

const REFRESH_MS = 60_000;
const weights = new Map<GatedFeature, FeatureStatus>(GATED_FEATURES.map((feature) => [feature, { feature, weight: 0, verdict: "UNTESTED", validatedAt: null, appliedBy: null }]));
let loadedAt = 0;
let loading: Promise<void> | null = null;

async function load(): Promise<void> {
  const rows = await prisma.featureValidation.findMany({ orderBy: { createdAt: "desc" }, take: 200 });
  for (const feature of GATED_FEATURES) {
    const latest = rows.find((row) => row.feature === feature);
    if (!latest) continue;
    // Only a KEEP verdict that was explicitly applied carries weight.
    const weight = latest.verdict === "KEEP" && latest.appliedWeight !== null ? latest.appliedWeight : 0;
    weights.set(feature, { feature, weight, verdict: latest.verdict as FeatureStatus["verdict"], validatedAt: latest.createdAt.toISOString(), appliedBy: latest.appliedBy });
  }
  loadedAt = Date.now();
}

/** Synchronous for the hot path; refreshes from the DB in the background. Unknown/failed -> 0. */
export function getFeatureWeight(feature: GatedFeature): number {
  if (Date.now() - loadedAt > REFRESH_MS && !loading) {
    loading = load()
      .catch((error) => logger.warn({ error }, "Feature weight refresh failed - gated features stay at their last weights"))
      .finally(() => {
        loading = null;
      });
  }
  return weights.get(feature)?.weight ?? 0;
}

export function getFeatureStatuses(): FeatureStatus[] {
  return GATED_FEATURES.map((feature) => weights.get(feature) as FeatureStatus);
}

export async function recordValidation(input: {
  feature: GatedFeature;
  verdict: "KEEP" | "DROP" | "INSUFFICIENT";
  recommendedWeight: number;
  metrics: Record<string, unknown>;
  underlyingSymbol: string;
  periodFrom: Date;
  periodTo: Date;
}): Promise<void> {
  await prisma.featureValidation.create({ data: { ...input, metrics: input.metrics as Prisma.InputJsonValue } });
  await load();
}

/** Admin action: turn a validated feature on. Refused unless its latest verdict is KEEP. */
export async function applyValidatedWeight(feature: GatedFeature, weight: number, appliedBy: string): Promise<FeatureStatus> {
  const latest = await prisma.featureValidation.findFirst({ where: { feature }, orderBy: { createdAt: "desc" } });
  if (!latest || latest.verdict !== "KEEP") {
    throw new BadRequestError(`${feature} has no KEEP verdict from an out-of-sample validation (latest: ${latest?.verdict ?? "none"}) - it stays at weight 0`);
  }
  const capped = Math.min(Math.max(0, weight), latest.recommendedWeight);
  await prisma.featureValidation.update({ where: { id: latest.id }, data: { appliedWeight: capped, appliedAt: new Date(), appliedBy } });
  await load();
  return weights.get(feature) as FeatureStatus;
}

/** Test hook. */
export function setFeatureWeightForTests(feature: GatedFeature, weight: number): void {
  weights.set(feature, { feature, weight, verdict: weight > 0 ? "KEEP" : "UNTESTED", validatedAt: null, appliedBy: "test" });
  loadedAt = Date.now();
}
