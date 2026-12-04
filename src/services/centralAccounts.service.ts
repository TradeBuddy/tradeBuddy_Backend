import type { CentralBrokerAccount } from "@prisma/client";
import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { BadRequestError, NotFoundError } from "../utils/errors.js";
import { decryptSecret, encryptSecret, parseKey } from "../utils/secretBox.js";
import type { UpstoxAppInput } from "../models/connection.model.js";
import * as repository from "../repositories/centralAccount.repository.js";
import { CENTRAL_SLOTS, type CentralSlot } from "../repositories/centralAccount.repository.js";
import * as upstoxService from "../integrations/upstox/upstox.service.js";
import type { UpstoxAppCredentials } from "./upstoxApp.service.js";
import * as marketService from "./market.service.js";
import { notifyLiveAccessChanged } from "./liveAccess.service.js";

/**
 * Up to three central Upstox accounts feed live market data to every user,
 * in priority order: the shared feed runs on the lowest slot whose token
 * works. It fails over to the next slot when
 *   - Upstox rejects the token (it is marked EXPIRED until reconnected), or
 *   - the feed keeps failing to connect on it (that slot cools down for
 *     FEED_FAILURE_COOLDOWN_MS, then is tried again),
 * and moves back up as soon as a higher slot works again - a reconnect, a
 * webhook token or the cooldown running out, caught by the watchdog below.
 */

export const FEED_FAILURE_COOLDOWN_MS = 5 * 60_000;
const WATCHDOG_MS = 60_000;
const STATE_TOKEN_EXPIRY = "10m";

export interface CentralSlotDto {
  slot: CentralSlot;
  /** NOT_SET_UP = never connected. */
  status: "CONNECTED" | "EXPIRED" | "DISCONNECTED" | "NOT_SET_UP";
  /** Token on file and not past its expiry. */
  usable: boolean;
  /** The shared feed is running on this slot right now. */
  active: boolean;
  /** Skipped by the feed until then, after it kept failing on this slot. */
  coolingDownUntil: string | null;
  connectedAt: string | null;
  tokenExpiresAt: string | null;
  /** Upstox client code of the connected account, partly masked. */
  upstoxAccount: string | null;
  /** This slot's own Upstox API app key, or null for the server's app. */
  apiKey: string | null;
  lastFailureAt: string | null;
  lastFailureReason: string | null;
}

// ---- Which slot the feed is on ---------------------------------------------

const cooldownUntil = new Map<number, number>();
let feedSlot: number | null = null;
let feedToken: string | null = null;
let rebalancing: Promise<void> = Promise.resolve();

function isUsable(row: Pick<CentralBrokerAccount, "status" | "accessToken" | "tokenExpiresAt">, now: Date): boolean {
  return row.status === "CONNECTED" && Boolean(row.accessToken) && !(row.tokenExpiresAt && row.tokenExpiresAt <= now);
}

function coolingDown(slot: number, nowMs: number): boolean {
  const until = cooldownUntil.get(slot);
  if (until === undefined) return false;
  if (until <= nowMs) {
    cooldownUntil.delete(slot);
    return false;
  }
  return true;
}

/** The account the feed should run on: the lowest usable slot that isn't cooling down (or, if all are, the lowest usable one). */
export async function pickActiveAccount(now: Date = new Date()): Promise<CentralBrokerAccount | null> {
  const usable = (await repository.findConnected()).filter((row) => isUsable(row, now));
  return usable.find((row) => !coolingDown(row.slot, now.getTime())) ?? usable[0] ?? null;
}

export function getFeedSlot(): number | null {
  return feedSlot;
}

/**
 * Puts the shared feed on the best account right now - switching (failover
 * or back to a recovered primary), starting it, or stopping it when no slot
 * works. Serialized, so overlapping triggers can't start two switches.
 */
export function rebalanceFeed(reason = "check"): Promise<void> {
  rebalancing = rebalancing.then(() => doRebalance(reason)).catch((error) => logger.error({ error }, "Central account rebalance failed"));
  return rebalancing;
}

async function doRebalance(reason: string): Promise<void> {
  const best = await pickActiveAccount();

  if (!best) {
    if (feedToken) {
      logger.error({ reason, previousSlot: feedSlot }, "No central Upstox account works - live data is off for every user");
      marketService.stopLiveFeed();
    }
    const changed = feedSlot !== null;
    feedSlot = null;
    feedToken = null;
    if (changed) notifyLiveAccessChanged();
    return;
  }

  if (best.accessToken === feedToken) return;

  const previousSlot = feedSlot;
  if (previousSlot !== null && previousSlot !== best.slot) {
    logger.warn({ from: previousSlot, to: best.slot, reason }, `Live data feed switching from central account ${previousSlot} to ${best.slot}`);
  } else {
    logger.info({ slot: best.slot, reason }, `Live data feed running on central account ${best.slot}`);
  }
  feedSlot = best.slot;
  feedToken = best.accessToken;
  await marketService.ensureLiveFeedStarted(best.accessToken as string);
  notifyLiveAccessChanged();
}

/**
 * The feed failed on this token. "auth" = Upstox rejected it (expired or
 * revoked) - that slot stays out until reconnected. "unhealthy" = the feed
 * keeps failing to connect on it - that slot cools down, then is retried.
 */
export async function reportFeedFailure(token: string, kind: "auth" | "unhealthy"): Promise<void> {
  if (kind === "auth") {
    const slots = await repository.markExpiredByAccessToken(token, "Upstox rejected the access token");
    if (slots.length) logger.error({ slots }, "Upstox rejected a central account's token - failing over");
  } else if (token === feedToken && feedSlot !== null) {
    cooldownUntil.set(feedSlot, Date.now() + FEED_FAILURE_COOLDOWN_MS);
    await repository.recordFailure(feedSlot as CentralSlot, "Live feed kept failing to connect");
    logger.error({ slot: feedSlot }, "Live feed keeps failing on this central account - trying the next one");
  }
  await rebalanceFeed(kind === "auth" ? "token rejected" : "feed failing");
}

let watchdog: NodeJS.Timeout | null = null;

/** Re-checks once a minute: catches tokens expiring on their own and a recovered primary to move back to. */
export function startFailoverWatchdog(): void {
  if (watchdog) return;
  void rebalanceFeed("startup");
  watchdog = setInterval(() => void rebalanceFeed("watchdog"), WATCHDOG_MS);
  watchdog.unref?.();
}

export function stopFailoverWatchdog(): void {
  if (watchdog) clearInterval(watchdog);
  watchdog = null;
}

/** For tests. */
export function resetFailoverState(): void {
  cooldownUntil.clear();
  feedSlot = null;
  feedToken = null;
  rebalancing = Promise.resolve();
}

// ---- Admin management ------------------------------------------------------

function maskAccount(ucc: string | null): string | null {
  if (!ucc) return null;
  return ucc.length <= 3 ? ucc : `${"•".repeat(Math.max(0, ucc.length - 3))}${ucc.slice(-3)}`;
}

export async function listSlots(now: Date = new Date()): Promise<CentralSlotDto[]> {
  const rows = new Map((await repository.findAll()).map((row) => [row.slot, row]));
  return CENTRAL_SLOTS.map((slot) => {
    const row = rows.get(slot);
    const until = cooldownUntil.get(slot);
    return {
      slot,
      status: !row || !row.accessToken ? "NOT_SET_UP" : row.status,
      usable: row ? isUsable(row, now) : false,
      active: feedSlot === slot,
      coolingDownUntil: until && until > now.getTime() ? new Date(until).toISOString() : null,
      connectedAt: row?.connectedAt?.toISOString() ?? null,
      tokenExpiresAt: row?.tokenExpiresAt?.toISOString() ?? null,
      upstoxAccount: maskAccount(row?.upstoxUserId ?? null),
      apiKey: row?.apiKey ?? null,
      lastFailureAt: row?.lastFailureAt?.toISOString() ?? null,
      lastFailureReason: row?.lastFailureReason ?? null,
    };
  });
}

function encryptionKey(): Buffer {
  try {
    return parseKey(env.upstoxAutoLogin.credentialsKey);
  } catch (error) {
    throw new BadRequestError(`Saving Upstox API keys is unavailable: ${(error as Error).message}`);
  }
}

export async function resolveSlotApp(slot: CentralSlot): Promise<UpstoxAppCredentials> {
  const row = await repository.findBySlot(slot);
  if (!row?.apiKey || !row.apiSecretEnc) return { clientId: env.upstox.clientId, clientSecret: env.upstox.clientSecret, own: false };
  try {
    return { clientId: row.apiKey, clientSecret: decryptSecret(row.apiSecretEnc, encryptionKey()), own: true };
  } catch {
    throw new BadRequestError(`The saved Upstox API secret for account ${slot} can't be read any more - save its API key and secret again.`);
  }
}

export async function saveSlotApp(slot: CentralSlot, input: UpstoxAppInput): Promise<CentralSlotDto[]> {
  await repository.saveApp(slot, { apiKey: input.apiKey, apiSecretEnc: encryptSecret(input.apiSecret, encryptionKey()) });
  return listSlots();
}

export async function removeSlotApp(slot: CentralSlot): Promise<CentralSlotDto[]> {
  await repository.saveApp(slot, null);
  return listSlots();
}

export interface CentralOAuthState {
  userId: string;
  slot: CentralSlot;
}

export async function getSlotLoginUrl(adminUserId: string, slot: CentralSlot): Promise<{ loginUrl: string }> {
  const state = jwt.sign({ userId: adminUserId, slot } satisfies CentralOAuthState, env.jwt.secret, { expiresIn: STATE_TOKEN_EXPIRY });
  return { loginUrl: upstoxService.buildLoginUrl(state, await resolveSlotApp(slot)) };
}

/** The OAuth callback for a central slot (connection.service.ts routes it here by the state's slot). */
export async function completeSlotLogin(slot: CentralSlot, code: string): Promise<void> {
  const app = await resolveSlotApp(slot);
  const { accessToken, expiresInSeconds, upstoxUserId } = await upstoxService.exchangeAuthorizationCode(code, app).catch((error: unknown) => {
    if (app.own && error instanceof Error && /client_id|client_secret|credential/i.test(error.message)) {
      throw new BadRequestError(`Upstox rejected the API Secret saved for account ${slot} (API key ending ${app.clientId.slice(-4)}) - save it again`);
    }
    throw error;
  });

  // The same Upstox account in two slots is no backup at all - each must be a different account.
  if (upstoxUserId) {
    const elsewhere = (await repository.findByUpstoxUserId(upstoxUserId)).find((row) => row.slot !== slot && row.accessToken);
    if (elsewhere) {
      throw new BadRequestError(`That Upstox account is already central account ${elsewhere.slot} - sign in with a different Upstox account for account ${slot}`);
    }
  }

  await repository.saveToken(slot, {
    accessToken,
    tokenExpiresAt: expiresInSeconds ? new Date(Date.now() + expiresInSeconds * 1000) : null,
    upstoxUserId,
  });
  cooldownUntil.delete(slot);
  logger.info({ slot }, `Central Upstox account ${slot} connected`);
  await rebalanceFeed(`account ${slot} connected`);
}

export async function disconnectSlot(slot: CentralSlot): Promise<CentralSlotDto[]> {
  if (!(await repository.findBySlot(slot))) throw new NotFoundError(`Central account ${slot} isn't set up`);
  await repository.setStatus(slot, "DISCONNECTED");
  cooldownUntil.delete(slot);
  await rebalanceFeed(`account ${slot} disconnected`);
  return listSlots();
}

/**
 * Upstox's Access Token Request webhook for a central account: matched by the
 * Upstox user id, and only when the payload's client_id is that slot's app
 * (or the server's app for a slot without one). Returns whether it matched.
 */
export async function applyWebhookToken(payload: { client_id: string; user_id: string; access_token: string }, tokenExpiresAt: Date | null): Promise<boolean> {
  const rows = (await repository.findByUpstoxUserId(payload.user_id)).filter((row) =>
    row.apiKey ? row.apiKey === payload.client_id : payload.client_id === env.upstox.clientId
  );
  for (const row of rows) {
    await repository.refreshToken(row.slot as CentralSlot, { accessToken: payload.access_token, tokenExpiresAt });
    cooldownUntil.delete(row.slot);
  }
  if (rows.length) await rebalanceFeed("webhook token");
  return rows.length > 0;
}
