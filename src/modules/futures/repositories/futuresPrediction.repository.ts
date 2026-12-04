import type { Prisma } from "@prisma/client";
import { prisma } from "../../../config/database.js";

/** FuturesPrediction (immutable) and FuturesPredictionOutcome (written once). */

export function create(data: Prisma.FuturesPredictionCreateInput) {
  return prisma.futuresPrediction.create({ data });
}

/** The latest prediction for an underlying + profile whose horizon hasn't ended and that has no outcome yet. */
export function findOpen(underlying: string, profile: string, now: Date) {
  return prisma.futuresPrediction.findFirst({
    where: { underlying, profile, horizonEndsAt: { gt: now }, outcome: null, track: "SIGNAL" },
    orderBy: { predictedAt: "desc" },
    select: { id: true, signal: true, strategyId: true },
  });
}

export function findAwaitingOutcome(limit: number) {
  return prisma.futuresPrediction.findMany({ where: { outcome: null, track: "SIGNAL" }, orderBy: { predictedAt: "asc" }, take: limit });
}

export function createOutcome(data: Prisma.FuturesPredictionOutcomeUncheckedCreateInput) {
  return prisma.futuresPredictionOutcome.create({ data });
}

export function list(where: Prisma.FuturesPredictionWhereInput, limit: number) {
  // Published signals only - research forward paper trades have their own summary.
  return prisma.futuresPrediction.findMany({ where: { ...where, track: "SIGNAL" }, orderBy: { predictedAt: "desc" }, take: limit, include: { outcome: true } });
}

export function listForSummary(where: Prisma.FuturesPredictionWhereInput) {
  return prisma.futuresPrediction.findMany({ where: { ...where, track: "SIGNAL" }, select: { strategyId: true, profile: true, signal: true, outcome: { select: { result: true, realizedR: true } } } });
}
