import type { CentralBrokerAccount } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";

/** Slots 1 (primary) to 3 (last backup) - see CentralBrokerAccount in schema.prisma. */
export const CENTRAL_SLOTS = [1, 2, 3] as const;
export type CentralSlot = (typeof CENTRAL_SLOTS)[number];

export function isCentralSlot(value: unknown): value is CentralSlot {
  return CENTRAL_SLOTS.includes(Number(value) as CentralSlot);
}

async function run<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    logger.error({ error }, `Central broker account: ${what} failed`);
    throw new DatabaseError(`Failed to ${what}`);
  }
}

/** Every configured slot, primary first. */
export function findAll(): Promise<CentralBrokerAccount[]> {
  return run("load central broker accounts", () => prisma.centralBrokerAccount.findMany({ orderBy: { slot: "asc" } }));
}

export function findBySlot(slot: CentralSlot): Promise<CentralBrokerAccount | null> {
  return run("load a central broker account", () => prisma.centralBrokerAccount.findUnique({ where: { slot } }));
}

/** Slots whose token is on file as CONNECTED, primary first - expiry is checked by the caller. */
export function findConnected(): Promise<CentralBrokerAccount[]> {
  return run("load connected central broker accounts", () =>
    prisma.centralBrokerAccount.findMany({ where: { status: "CONNECTED", accessToken: { not: null } }, orderBy: { slot: "asc" } })
  );
}

export function findByUpstoxUserId(upstoxUserId: string): Promise<CentralBrokerAccount[]> {
  return run("find central broker accounts by Upstox user", () =>
    prisma.centralBrokerAccount.findMany({ where: { upstoxUserId }, orderBy: { slot: "asc" } })
  );
}

export function saveToken(
  slot: CentralSlot,
  params: { accessToken: string; tokenExpiresAt: Date | null; upstoxUserId?: string | null }
): Promise<CentralBrokerAccount> {
  const now = new Date();
  const data = {
    accessToken: params.accessToken,
    tokenExpiresAt: params.tokenExpiresAt,
    status: "CONNECTED" as const,
    ...(params.upstoxUserId ? { upstoxUserId: params.upstoxUserId } : {}),
    lastTokenUpdatedAt: now,
    lastFailureAt: null,
    lastFailureReason: null,
  };
  return run("save a central broker token", () =>
    prisma.centralBrokerAccount.upsert({
      where: { slot },
      create: { slot, connectedAt: now, ...data },
      update: { connectedAt: now, ...data },
    })
  );
}

/** A webhook-delivered token for an account already on file - never creates a slot. */
export function refreshToken(slot: CentralSlot, params: { accessToken: string; tokenExpiresAt: Date | null }): Promise<CentralBrokerAccount> {
  return run("refresh a central broker token", () =>
    prisma.centralBrokerAccount.update({
      where: { slot },
      data: { ...params, status: "CONNECTED", lastTokenUpdatedAt: new Date(), lastFailureAt: null, lastFailureReason: null },
    })
  );
}

export function setStatus(slot: CentralSlot, status: "DISCONNECTED" | "EXPIRED", reason?: string): Promise<unknown> {
  return run("update a central broker account", () =>
    prisma.centralBrokerAccount.updateMany({
      where: { slot },
      data: { status, ...(reason ? { lastFailureAt: new Date(), lastFailureReason: reason } : {}) },
    })
  );
}

/** The feed rejected this token - flag whichever slot holds it. Returns the slots flagged. */
export async function markExpiredByAccessToken(accessToken: string, reason: string): Promise<number[]> {
  const rows = await run("find a central broker account by token", () =>
    prisma.centralBrokerAccount.findMany({ where: { accessToken, status: "CONNECTED" }, select: { slot: true } })
  );
  if (rows.length) {
    await run("expire a central broker account", () =>
      prisma.centralBrokerAccount.updateMany({
        where: { accessToken, status: "CONNECTED" },
        data: { status: "EXPIRED", lastFailureAt: new Date(), lastFailureReason: reason },
      })
    );
  }
  return rows.map((row) => row.slot);
}

export function recordFailure(slot: CentralSlot, reason: string): Promise<unknown> {
  return run("record a central broker failure", () =>
    prisma.centralBrokerAccount.updateMany({ where: { slot }, data: { lastFailureAt: new Date(), lastFailureReason: reason } })
  );
}

export function saveApp(slot: CentralSlot, app: { apiKey: string; apiSecretEnc: string } | null): Promise<CentralBrokerAccount> {
  const data = app ?? { apiKey: null, apiSecretEnc: null };
  return run("save a central broker Upstox app", () =>
    prisma.centralBrokerAccount.upsert({ where: { slot }, create: { slot, ...data }, update: data })
  );
}

/** Slots whose own Upstox app has this client_id - for the token webhook. */
export function findSlotsByApiKey(apiKey: string): Promise<number[]> {
  return run("find central broker accounts by API key", async () =>
    (await prisma.centralBrokerAccount.findMany({ where: { apiKey }, select: { slot: true } })).map((row) => row.slot)
  );
}
