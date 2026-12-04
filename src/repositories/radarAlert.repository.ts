import type { RadarAlert } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";
import type { RadarAlertDto } from "../models/radar.model.js";

/**
 * PRD §30 Notification Service: persists every broadcast radar alert so it
 * survives a page refresh or a client that was offline/disconnected when it
 * fired - previously alerts only lived in the frontend's in-memory Redux
 * state, fed solely by the WebSocket.
 */
export async function create(alert: RadarAlertDto): Promise<void> {
  try {
    await prisma.radarAlert.create({
      data: {
        id: alert.id,
        type: alert.type,
        underlyingSymbol: alert.underlyingSymbol,
        strategy: alert.strategy ?? null,
        previousState: alert.previousState ?? null,
        newState: alert.newState ?? null,
        confidenceScore: alert.confidenceScore ?? null,
        scoreShift: alert.scoreShift ?? null,
        message: alert.message,
        createdAt: new Date(alert.timestamp),
      },
    });
  } catch (error) {
    // Alert ids are deterministic per broadcast (see radar.service.ts) but not
    // guaranteed globally unique across process restarts - a duplicate-key
    // failure here should never take down the alert broadcast path.
    logger.warn({ error, alertId: alert.id }, "Failed to persist radar alert");
  }
}

function toDto(row: RadarAlert): RadarAlertDto {
  return {
    id: row.id,
    type: row.type as RadarAlertDto["type"],
    underlyingSymbol: row.underlyingSymbol,
    strategy: (row.strategy ?? undefined) as RadarAlertDto["strategy"],
    previousState: (row.previousState ?? undefined) as RadarAlertDto["previousState"],
    newState: (row.newState ?? undefined) as RadarAlertDto["newState"],
    confidenceScore: row.confidenceScore ?? undefined,
    scoreShift: row.scoreShift ?? undefined,
    message: row.message,
    timestamp: row.createdAt.toISOString(),
  };
}

/** Most recent alerts, newest first - `since` (exclusive) lets a client that already has a page fetch only what it's missing. */
/** `symbols`: only alerts about these stocks, plus market-wide ones (`alsoSymbols`, e.g. "MARKET"). */
export async function findRecent(limit: number, since?: Date, symbols?: string[], alsoSymbols: string[] = []): Promise<RadarAlertDto[]> {
  try {
    const rows = await prisma.radarAlert.findMany({
      where: {
        ...(since ? { createdAt: { gt: since } } : {}),
        ...(symbols ? { underlyingSymbol: { in: [...symbols, ...alsoSymbols] } } : {}),
      },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
    return rows.map(toDto);
  } catch (error) {
    logger.error({ error }, "Failed to fetch recent radar alerts");
    throw new DatabaseError("Failed to fetch radar alerts");
  }
}
