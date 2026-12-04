import type { BrokerConnection } from "@prisma/client";
import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { BadRequestError, NotFoundError } from "../utils/errors.js";
import { currentTokenRequestSlotMinutes, isSameIstDay } from "../utils/marketHours.js";
import type { BrokerConnectionDto, LoginUrlResponseDto, UpstoxAccessTokenWebhookInput } from "../models/connection.model.js";
import * as connectionRepository from "../repositories/connection.repository.js";
import * as upstoxService from "../integrations/upstox/upstox.service.js";
import * as upstoxAppService from "./upstoxApp.service.js";
import * as marketService from "./market.service.js";
import { notifyLiveAccessChanged } from "./liveAccess.service.js";

const STATE_TOKEN_EXPIRY = "10m";

interface OAuthState {
  userId: string;
}

function toDto(connection: {
  id: string;
  broker: string;
  status: string;
  connectedAt: Date;
  tokenExpiresAt: Date | null;
}): BrokerConnectionDto {
  return {
    id: connection.id,
    broker: connection.broker,
    status: connection.status as BrokerConnectionDto["status"],
    connectedAt: connection.connectedAt.toISOString(),
    tokenExpiresAt: connection.tokenExpiresAt ? connection.tokenExpiresAt.toISOString() : null,
  };
}

/**
 * Handles broker (Upstox) authentication/connection lifecycle. Market data
 * and portfolio access depend on a valid connection managed here.
 */
export async function getLoginUrl(userId: string): Promise<LoginUrlResponseDto> {
  const state = jwt.sign({ userId } satisfies OAuthState, env.jwt.secret, {
    expiresIn: STATE_TOKEN_EXPIRY,
  });
  // The user's own Upstox app when they saved one - an Indie app only lets its creator sign in.
  const app = await upstoxAppService.resolveApp(userId);

  return { loginUrl: upstoxService.buildLoginUrl(state, app) };
}

export async function handleCallback(code: string, state: string): Promise<BrokerConnectionDto> {
  try {
    const { userId } = jwt.verify(state, env.jwt.secret) as OAuthState;

    // Must be the same app the login URL was built with - the code is only valid for that client_id.
    const app = await upstoxAppService.resolveApp(userId);
    const { accessToken, expiresInSeconds, upstoxUserId } = await upstoxService
      .exchangeAuthorizationCode(code, app)
      .catch((error: unknown) => {
        // The login page already accepted this API key, so a credentials rejection here means the saved secret is wrong.
        if (app.own && error instanceof Error && /client_id|client_secret|credential/i.test(error.message)) {
          throw new BadRequestError(
            `Upstox rejected the API Secret saved for your app (API key ending ${app.clientId.slice(-4)}). Open your app on Upstox, copy its API Secret again, then choose "Change" under "Your Upstox API app" and save it`
          );
        }
        throw error;
      });

    const tokenExpiresAt = expiresInSeconds
      ? new Date(Date.now() + expiresInSeconds * 1000)
      : null;

    const connection = await connectionRepository.upsert({
      userId,
      accessToken,
      tokenExpiresAt,
      upstoxUserId,
    });

    // The upstream feed is a single shared connection, started once by
    // whichever user connects first - but who may *see* its data is per user
    // (see liveAccess.service.ts), so tell any open sockets this user is in.
    void marketService.ensureLiveFeedStarted(accessToken);
    notifyLiveAccessChanged(userId);

    return toDto(connection);
  } catch (error) {
    logger.error({ error }, "Failed to handle Upstox OAuth callback");

    if (error instanceof jwt.JsonWebTokenError) {
      throw new BadRequestError("Invalid or expired OAuth state");
    }

    throw error;
  }
}

export async function getStatus(userId: string): Promise<BrokerConnectionDto> {
  const connection = await connectionRepository.findActiveByUserId(userId);

  if (!connection) {
    throw new NotFoundError("No broker connection found");
  }

  return toDto(connection);
}

export async function disconnect(userId: string): Promise<void> {
  await connectionRepository.updateStatus(userId, "DISCONNECTED");

  // Cut this user's live data off immediately on any open websocket.
  notifyLiveAccessChanged(userId);

  // The shared feed may be running on this very user's token. Hand it to
  // another connected user if there is one; otherwise stop it, so nothing
  // keeps streaming after the last account has disconnected.
  const remaining = await connectionRepository.findAnyConnected();
  if (remaining) {
    void marketService.ensureLiveFeedStarted(remaining.accessToken);
  } else {
    marketService.stopLiveFeed();
  }
}

export async function getAccessToken(userId: string): Promise<string> {
  const connection = await connectionRepository.findActiveByUserId(userId);

  if (!connection || connection.status !== "CONNECTED") {
    throw new NotFoundError("No active broker connection. Please connect your broker account.");
  }

  return connection.accessToken;
}

/** Defensive - Upstox's published docs don't pin down an exact timestamp format for this field, so this never assumes one; an unparseable value is treated as "not provided," not an error. */
function parseUpstoxTimestamp(value: string | undefined): Date | null {
  if (!value) {
    return null;
  }

  // Upstox's notifier webhook documents these timestamps as strings, but
  // the values in its examples are Unix epoch milliseconds (for example
  // "1731448800000"). `new Date()` does not parse that numeric string as an
  // epoch, so handle numeric values explicitly while retaining support for
  // ISO timestamps in case Upstox sends those too.
  const numericTimestamp = /^\d+$/.test(value) ? Number(value) : null;
  const parsed = new Date(numericTimestamp ?? value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Access Token Request webhook - Upstox POSTs here once a user approves a
 * token request, carrying the newly issued token for one Upstox account
 * (identified by their own `user_id`/UCC, not a TradeBuddy userId).
 *
 * Upstox's docs state this endpoint "should not require authentication" and
 * publish no signature/HMAC scheme for it, so the one authenticity check
 * actually available is the payload's `client_id`: either the server's own
 * configured Upstox app, or a user's own app (upstoxApp.service.ts) - and
 * then only that user's connection can be updated. Anything else is rejected
 * rather than trusted blindly.
 *
 * Idempotent by construction: this always *updates* an existing connection
 * row (never creates one), keyed by the UCC already captured during that
 * user's earlier OAuth login - so Upstox retrying/duplicating the same
 * event just reapplies the same values to the same row rather than
 * creating anything new or corrupting the stored token.
 */
export async function handleAccessTokenWebhookEvent(payload: UpstoxAccessTokenWebhookInput): Promise<void> {
  // null = the server's default app (any connection); a list = the users who registered this client_id as their own app.
  const ownerUserIds = payload.client_id === env.upstox.clientId ? null : await upstoxAppService.userIdsForClientId(payload.client_id);
  if (ownerUserIds && ownerUserIds.length === 0) {
    logger.warn({ receivedClientId: payload.client_id }, "Upstox Access Token webhook client_id matches no known Upstox app - rejecting");
    throw new BadRequestError("Unrecognized Upstox client_id");
  }

  const tokenExpiresAt = parseUpstoxTimestamp(payload.expires_at);

  const updated = await connectionRepository.updateTokenByUpstoxUserId(
    payload.user_id,
    { accessToken: payload.access_token, tokenExpiresAt },
    ownerUserIds ?? undefined
  );

  if (!updated) {
    // Not a system failure - this Upstox account has never completed the
    // normal OAuth login (nothing has recorded its UCC yet), so there's no
    // TradeBuddy connection row to update. Logged without the token.
    logger.warn({ upstoxUserId: payload.user_id }, "Upstox Access Token webhook received for an Upstox account with no matching TradeBuddy connection");
    throw new NotFoundError("No TradeBuddy broker connection found for this Upstox account");
  }

  // Same reasoning as handleCallback's own call above - whichever
  // connection's token was just refreshed can re-arm the shared live feed.
  void marketService.ensureLiveFeedStarted(payload.access_token);
  notifyLiveAccessChanged(updated.userId);

  logger.info({ upstoxUserId: payload.user_id, userId: updated.userId }, "Upstox token received through webhook");
}

/** True when this connection's stored token was already confirmed (OAuth login or webhook) sometime today (IST) - the primary "nothing to do" gate. */
function hasValidTokenToday(connection: BrokerConnection, now: Date): boolean {
  return connection.status === "CONNECTED" && isSameIstDay(connection.lastTokenUpdatedAt, now);
}

/**
 * True when a request has already been sent today. The later scheduler slots
 * are fallbacks for a server that missed 08:00, not repeated reminders: once
 * Upstox has notified the user today, do not send another request that could
 * leave a newer approval pending after they approved the first one.
 */
function alreadyRequestedToday(connection: BrokerConnection, now: Date): boolean {
  return Boolean(connection.lastTokenRequestAt && isSameIstDay(connection.lastTokenRequestAt, now));
}

export interface ScheduledTokenRequestSummary {
  slotMinutes: number | null;
  evaluated: number;
  requested: number;
  skippedAlreadyValid: number;
  skippedAlreadyPending: number;
  failed: number;
}

/**
 * The 08:00 / 08:30 / 08:45 / 09:00 IST daily Access Token Request job.
 * Called both by the interval timer below and directly by tests/an
 * admin-triggered manual run - accepting `now` as a parameter (rather than
 * always reading the system clock) is what makes both possible without a
 * separate test-only code path.
 *
 * Every decision here is re-derived from the connection's own persisted
 * timestamps on every call, not from any in-memory state, which is what
 * keeps this safe to call repeatedly (every tick) and safe across a server
 * restart mid-morning - see hasValidTokenToday/alreadyRequestedToday.
 *
 * One user's failure is caught and logged without aborting the rest of the
 * batch, per the PRD's explicit error-isolation requirement.
 */
export async function runScheduledTokenRequests(now: Date = new Date()): Promise<ScheduledTokenRequestSummary> {
  const slotMinutes = currentTokenRequestSlotMinutes(now);

  const summary: ScheduledTokenRequestSummary = {
    slotMinutes,
    evaluated: 0,
    requested: 0,
    skippedAlreadyValid: 0,
    skippedAlreadyPending: 0,
    failed: 0,
  };

  // Outside the 08:00-09:00 IST window (before it starts, or a weekend) -
  // deliberately does not keep inventing later slots past 09:00.
  if (slotMinutes === null) {
    return summary;
  }

  const connections = await connectionRepository.findSchedulableConnections();
  summary.evaluated = connections.length;

  for (const connection of connections) {
    try {
      if (hasValidTokenToday(connection, now)) {
        logger.info({ userId: connection.userId }, "Upstox token request skipped - valid token exists");
        summary.skippedAlreadyValid++;
        continue;
      }

      if (alreadyRequestedToday(connection, now)) {
        logger.info({ userId: connection.userId }, "Upstox token request skipped - today's request was already sent");
        summary.skippedAlreadyPending++;
        continue;
      }

      await upstoxService.requestAccessToken(await upstoxAppService.resolveApp(connection.userId));
      await connectionRepository.markTokenRequested(connection.id, "PENDING");
      logger.info({ userId: connection.userId }, `Upstox token request initiated for user ${connection.userId}`);
      summary.requested++;
    } catch (error) {
      // A failure for one user must never stop the others.
      logger.error({ error, userId: connection.userId }, "Upstox token request failed for user");
      summary.failed++;

      try {
        await connectionRepository.markTokenRequested(connection.id, "FAILED");
      } catch (innerError) {
        logger.error({ error: innerError, userId: connection.userId }, "Failed to record failed Upstox token request");
      }
    }
  }

  return summary;
}

let tokenRequestSchedulerTimer: NodeJS.Timeout | null = null;

/**
 * Starts the recurring tick that drives runScheduledTokenRequests. A 60s
 * interval is frequent enough to catch each of the four IST slots promptly
 * without hammering Upstox's API - the actual "should anything happen right
 * now" decision lives entirely in runScheduledTokenRequests itself, which
 * this timer just calls on a schedule.
 */
export function startTokenRequestScheduler(intervalMs = 60_000): void {
  if (tokenRequestSchedulerTimer) {
    return;
  }

  logger.info({ intervalMs }, "Starting Upstox Access Token Request scheduler");

  tokenRequestSchedulerTimer = setInterval(() => {
    runScheduledTokenRequests().catch((error) => {
      logger.error({ error }, "Scheduled Upstox token request batch failed");
    });
  }, intervalMs);
}

export function stopTokenRequestScheduler(): void {
  if (tokenRequestSchedulerTimer) {
    clearInterval(tokenRequestSchedulerTimer);
    tokenRequestSchedulerTimer = null;
    logger.info("Stopped Upstox Access Token Request scheduler");
  }
}
