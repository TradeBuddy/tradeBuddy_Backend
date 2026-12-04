import { env } from "../config/env.js";
import { BadRequestError } from "../utils/errors.js";
import { decryptSecret, encryptSecret, parseKey } from "../utils/secretBox.js";
import type { UpstoxAppInput, UpstoxAppStatusDto } from "../models/connection.model.js";
import * as repository from "../repositories/upstoxApp.repository.js";

/**
 * Which Upstox API app a user signs in through. Upstox "Indie" apps only let
 * the account that created them log in, so every user can register their own
 * app (same redirect URL as the server's) and save its key + secret here.
 * Users without one use the server's UPSTOX_CLIENT_ID app - which works for
 * that app's owner, or for everyone once Upstox grants a Multi-Client app.
 */

export interface UpstoxAppCredentials {
  clientId: string;
  clientSecret: string;
  /** True when this is the user's own app, false for the server's default. */
  own: boolean;
}

function encryptionKey(): Buffer {
  try {
    return parseKey(env.upstoxAutoLogin.credentialsKey);
  } catch (error) {
    throw new BadRequestError(`Saving Upstox API keys is unavailable: ${(error as Error).message}`);
  }
}

const defaultApp = (): UpstoxAppCredentials => ({ clientId: env.upstox.clientId, clientSecret: env.upstox.clientSecret, own: false });

/** The webhook path next to the OAuth callback - what users paste as their app's "Notifier webhook URL". */
export function webhookUrl(): string | null {
  const callback = env.upstox.redirectUri.replace(/\/+$/, "");
  return callback.endsWith("/callback") ? `${callback.slice(0, -"/callback".length)}/upstox/webhook` : null;
}

export async function resolveApp(userId: string): Promise<UpstoxAppCredentials> {
  const row = await repository.findByUserId(userId);
  if (!row) return defaultApp();
  let clientSecret: string;
  try {
    clientSecret = decryptSecret(row.apiSecretEnc, encryptionKey());
  } catch {
    throw new BadRequestError("Your saved Upstox API secret can't be read any more - enter your API key and secret again.");
  }
  return { clientId: row.apiKey, clientSecret, own: true };
}

/** Users whose own app has this client_id (usually one). */
export async function userIdsForClientId(clientId: string): Promise<string[]> {
  return repository.findUserIdsByApiKey(clientId);
}

export async function getStatus(userId: string): Promise<UpstoxAppStatusDto> {
  const row = await repository.findByUserId(userId);
  return {
    configured: Boolean(row),
    apiKey: row?.apiKey ?? null,
    updatedAt: row?.updatedAt.toISOString() ?? null,
    redirectUri: env.upstox.redirectUri,
    webhookUrl: webhookUrl(),
  };
}

export async function saveApp(userId: string, input: UpstoxAppInput): Promise<UpstoxAppStatusDto> {
  await repository.upsert(userId, { apiKey: input.apiKey, apiSecretEnc: encryptSecret(input.apiSecret, encryptionKey()) });
  return getStatus(userId);
}

export async function removeApp(userId: string): Promise<UpstoxAppStatusDto> {
  await repository.remove(userId);
  return getStatus(userId);
}
