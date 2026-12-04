import type { BrokerConnection, BrokerConnectionStatus, TokenRequestStatus } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";
import * as centralAccountRepository from "./centralAccount.repository.js";

const DEFAULT_BROKER = "UPSTOX";

export async function findActiveByUserId(userId: string): Promise<BrokerConnection | null> {
  try {
    return await prisma.brokerConnection.findUnique({
      where: { userId_broker: { userId, broker: DEFAULT_BROKER } },
    });
  } catch (error) {
    logger.error({ error, userId }, "Failed to find broker connection");
    throw new DatabaseError("Failed to fetch broker connection");
  }
}

/**
 * A central Upstox account's token, in the shape the server jobs need. The
 * central accounts live in their own table (centralAccount.repository.ts).
 */
export interface CentralConnection {
  id: string;
  slot: number;
  accessToken: string;
  status: BrokerConnectionStatus;
  tokenExpiresAt: Date | null;
  connectedAt: Date;
}

/**
 * The token every server job and REST market-data call uses - the best
 * working central account (lowest slot whose token hasn't expired). Users
 * have no Upstox setup of their own, so a leftover user connection is never used.
 */
export async function findAnyConnected(): Promise<CentralConnection | null> {
  return findCentralConnection();
}

/**
 * The best central account: the lowest slot (1 → 2 → 3) that is CONNECTED
 * and not past its token expiry. Null = none works, so live data is off.
 * The live feed itself may be on a later slot while a failing one cools
 * down - see centralAccounts.service.ts.
 */
export async function findCentralConnection(now: Date = new Date()): Promise<CentralConnection | null> {
  const rows = await centralAccountRepository.findConnected();
  const usable = rows.find((row) => row.accessToken && !(row.tokenExpiresAt && row.tokenExpiresAt <= now));
  if (!usable) return null;
  return {
    id: usable.id,
    slot: usable.slot,
    accessToken: usable.accessToken as string,
    status: usable.status,
    tokenExpiresAt: usable.tokenExpiresAt,
    connectedAt: usable.connectedAt ?? usable.updatedAt,
  };
}

/** Most recently refreshed central account, usable or not - for "expired vs never connected" in the UI. */
export async function findLatestCentralAccount(): Promise<{ status: BrokerConnectionStatus; tokenExpiresAt: Date | null } | null> {
  const rows = await centralAccountRepository.findAll();
  return rows.filter((row) => row.accessToken).sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0] ?? null;
}

export async function upsert(params: {
  userId: string;
  accessToken: string;
  tokenExpiresAt: Date | null;
  /** Upstox's UCC, when the OAuth token response included it - see upstox.types.ts's UpstoxTokenResponse. */
  upstoxUserId?: string | null;
}): Promise<BrokerConnection> {
  try {
    const now = new Date();
    return await prisma.brokerConnection.upsert({
      where: { userId_broker: { userId: params.userId, broker: DEFAULT_BROKER } },
      create: {
        userId: params.userId,
        broker: DEFAULT_BROKER,
        accessToken: params.accessToken,
        tokenExpiresAt: params.tokenExpiresAt,
        status: "CONNECTED",
        upstoxUserId: params.upstoxUserId ?? undefined,
        lastTokenUpdatedAt: now,
        // A login just produced a real token, so any earlier scheduled
        // request (if this user's row already existed) is resolved.
        tokenRequestStatus: "RECEIVED",
      },
      update: {
        accessToken: params.accessToken,
        tokenExpiresAt: params.tokenExpiresAt,
        status: "CONNECTED",
        // Only overwrite if this call actually has a UCC - never blank out
        // an already-known one just because a later call didn't supply it.
        ...(params.upstoxUserId ? { upstoxUserId: params.upstoxUserId } : {}),
        lastTokenUpdatedAt: now,
        tokenRequestStatus: "RECEIVED",
      },
    });
  } catch (error) {
    logger.error({ error, userId: params.userId }, "Failed to upsert broker connection");
    throw new DatabaseError("Failed to save broker connection");
  }
}

/**
 * Access Token Request webhook lookup - the webhook payload's only per-user
 * field is Upstox's own `user_id` (UCC), captured against a connection row
 * during a prior OAuth login (see `upsert` above). Returns null (not a
 * throw) when no connection has this UCC on file yet - the caller treats
 * that as "unknown Upstox user," not a database failure.
 */
export async function findByUpstoxUserId(upstoxUserId: string): Promise<BrokerConnection | null> {
  try {
    return await prisma.brokerConnection.findFirst({
      where: { upstoxUserId, broker: DEFAULT_BROKER },
    });
  } catch (error) {
    logger.error({ error, upstoxUserId }, "Failed to find broker connection by Upstox user id");
    throw new DatabaseError("Failed to fetch broker connection");
  }
}

/**
 * Access Token Request webhook token update - keyed by Upstox's UCC rather
 * than TradeBuddy's own userId, since that's the only identifier the
 * webhook payload carries. An `update` (not `create`) by design: replaying
 * the same webhook event just reapplies the same values to the same row,
 * which is what makes this safe to call more than once for the same event
 * without any separate dedup bookkeeping.
 */
export async function updateTokenByUpstoxUserId(
  upstoxUserId: string,
  params: { accessToken: string; tokenExpiresAt: Date | null },
  /** Only these users' connections - set when the token came through a user's own Upstox app. */
  onlyUserIds?: string[]
): Promise<BrokerConnection | null> {
  try {
    const now = new Date();
    // upstoxUserId is only plain-indexed (nullable - a compound unique key
    // with broker isn't safe while existing rows can have it unset), so
    // this updates by filter rather than a unique `where`, then re-reads
    // the row - `updateMany` doesn't return the updated record itself.
    const where = { upstoxUserId, broker: DEFAULT_BROKER, ...(onlyUserIds ? { userId: { in: onlyUserIds } } : {}) };
    const result = await prisma.brokerConnection.updateMany({
      where,
      data: {
        accessToken: params.accessToken,
        tokenExpiresAt: params.tokenExpiresAt,
        status: "CONNECTED",
        lastTokenUpdatedAt: now,
        tokenRequestStatus: "RECEIVED",
      },
    });

    if (result.count === 0) {
      return null;
    }

    return await prisma.brokerConnection.findFirst({ where });
  } catch (error) {
    logger.error({ error, upstoxUserId }, "Failed to update broker connection token via webhook");
    throw new DatabaseError("Failed to update broker connection token");
  }
}

/**
 * Every connection the scheduled Access Token Request job can act on -
 * scoped to rows that actually have a UCC on file, since without one
 * there's structurally no way to match a future webhook callback back to
 * this user (see `upsert`'s doc comment). A connection lacking `upstoxUserId`
 * (e.g. it predates this feature and hasn't logged in again since) needs
 * one real OAuth login before the scheduler can help it at all.
 */
export async function findSchedulableConnections(): Promise<BrokerConnection[]> {
  try {
    return await prisma.brokerConnection.findMany({
      where: {
        broker: DEFAULT_BROKER,
        upstoxUserId: { not: null },
        // Users on the Telegram OTP login (upstoxAutoLogin.service.ts) get no
        // approval prompt - that flow brings their token in instead.
        NOT: { user: { upstoxAutoLogin: { is: { enabled: true, telegramChatId: { not: null } } } } },
      },
    });
  } catch (error) {
    logger.error({ error }, "Failed to list schedulable broker connections");
    throw new DatabaseError("Failed to fetch broker connections");
  }
}

/** Records that a scheduled Access Token Request was just sent (or failed to send) for this connection. */
export async function markTokenRequested(
  connectionId: string,
  status: Extract<TokenRequestStatus, "PENDING" | "FAILED">
): Promise<void> {
  try {
    await prisma.brokerConnection.update({
      where: { id: connectionId },
      data: { tokenRequestStatus: status, lastTokenRequestAt: new Date() },
    });
  } catch (error) {
    logger.error({ error, connectionId, status }, "Failed to record scheduled token request");
    throw new DatabaseError("Failed to update broker connection");
  }
}

export async function updateStatus(userId: string, status: BrokerConnectionStatus): Promise<void> {
  try {
    await prisma.brokerConnection.update({
      where: { userId_broker: { userId, broker: DEFAULT_BROKER } },
      data: { status },
    });
  } catch (error) {
    logger.error({ error, userId, status }, "Failed to update broker connection status");
    throw new DatabaseError("Failed to update broker connection status");
  }
}

/**
 * Upstox access tokens expire daily; the feed only learns this from a 401
 * on the *shared* websocket connection, which has no userId - just the dead
 * token. Matches on the token value so the right user's connection (there
 * may be several rows; only the one whose token actually failed) gets
 * flagged, instead of every connected user being forced to re-auth.
 */
export async function markExpiredByAccessToken(accessToken: string): Promise<void> {
  try {
    await prisma.brokerConnection.updateMany({
      where: { accessToken, status: "CONNECTED" },
      data: { status: "EXPIRED" },
    });
  } catch (error) {
    logger.error({ error }, "Failed to mark broker connection as expired");
    throw new DatabaseError("Failed to mark broker connection as expired");
  }
}
