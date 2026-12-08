import { Prisma, type TraderType, type User } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";

export async function findByEmail(email: string): Promise<User | null> {
  try {
    return await prisma.user.findUnique({ where: { email } });
  } catch (error) {
    logger.error({ error, email }, "Failed to find user by email");
    throw new DatabaseError("Failed to fetch user");
  }
}

export async function findByPhone(phone: string): Promise<User | null> {
  try {
    return await prisma.user.findUnique({ where: { phone } });
  } catch (error) {
    logger.error({ error }, "Failed to find user by phone");
    throw new DatabaseError("Failed to fetch user");
  }
}

export async function findById(id: string): Promise<User | null> {
  try {
    return await prisma.user.findUnique({ where: { id } });
  } catch (error) {
    logger.error({ error, id }, "Failed to find user by id");
    throw new DatabaseError("Failed to fetch user");
  }
}

export async function create(data: {
  email: string;
  passwordHash: string;
  name?: string;
}): Promise<User> {
  try {
    return await prisma.user.create({ data });
  } catch (error) {
    logger.error({ error, email: data.email }, "Failed to create user");
    throw new DatabaseError("Failed to create user");
  }
}

export async function updatePreferences(id: string, data: {
  riskLevel?: "CONSERVATIVE" | "MODERATE" | "AGGRESSIVE";
  traderType?: TraderType | null;
  preferredStrategies?: string[];
  preferredMarkets?: string[];
  minConfidence?: number;
  maxRisk?: "CONSERVATIVE" | "MODERATE" | "AGGRESSIVE";
  accountCapital?: number | null;
  maxRiskPerTradePercent?: number;
  explanationDetail?: "SIMPLE" | "STANDARD" | "DETAILED";
  notifyReadyOpportunity?: boolean;
  notifyStatusChanged?: boolean;
  notifyConfidenceDropped?: boolean;
  notifyHighEventRisk?: boolean;
}): Promise<User> {
  try {
    return await prisma.user.update({ where: { id }, data });
  } catch (error) {
    logger.error({ error, id }, "Failed to update user preferences");
    throw new DatabaseError("Failed to update user preferences");
  }
}

export async function acknowledgeRisk(id: string): Promise<User> {
  try {
    return await prisma.user.update({
      where: { id },
      data: { hasAcknowledgedRisk: true, riskAcknowledgedAt: new Date() },
    });
  } catch (error) {
    logger.error({ error, id }, "Failed to record risk acknowledgment");
    throw new DatabaseError("Failed to record risk acknowledgment");
  }
}

/** Locked-trade alert overrides only - null clears them back to the risk-level defaults. */
export async function updateTradeAlertPrefs(id: string, prefs: Record<string, unknown> | null): Promise<User> {
  try {
    return await prisma.user.update({ where: { id }, data: { tradeAlertPrefs: prefs === null ? Prisma.DbNull : (prefs as Prisma.InputJsonValue) } });
  } catch (error) {
    logger.error({ error, id }, "Failed to update trade alert preferences");
    throw new DatabaseError("Failed to update alert preferences");
  }
}

/** Users who opted into the paper auto-pilot (tradeAlertPrefs.autoPilotEnabled === true). */
export async function findAutoPilotUsers(): Promise<User[]> {
  try {
    return await prisma.user.findMany({ where: { tradeAlertPrefs: { path: ["autoPilotEnabled"], equals: true } } });
  } catch (error) {
    logger.error({ error }, "Failed to load auto-pilot users");
    throw new DatabaseError("Failed to load auto-pilot users");
  }
}

export async function findByIds(ids: string[]): Promise<User[]> {
  if (ids.length === 0) return [];
  try {
    return await prisma.user.findMany({ where: { id: { in: ids } } });
  } catch (error) {
    logger.error({ error }, "Failed to load users");
    throw new DatabaseError("Failed to fetch users");
  }
}

/** Every user, oldest first - for the admin user-management panel. */
export async function findAll(): Promise<User[]> {
  try {
    return await prisma.user.findMany({ orderBy: { createdAt: "asc" } });
  } catch (error) {
    logger.error({ error }, "Failed to load all users");
    throw new DatabaseError("Failed to fetch users");
  }
}

/** Merge only supplied keys so a worker cannot overwrite a user's concurrent toggle. */
export async function patchTradeAlertPrefs(id: string, patch: Record<string, unknown>): Promise<void> {
  try {
    await prisma.$executeRaw`
      UPDATE "User"
      SET "tradeAlertPrefs" = COALESCE(NULLIF("tradeAlertPrefs", 'null'::jsonb), '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb
      WHERE "id" = ${id}
    `;
  } catch (error) {
    logger.error({ error, id }, "Failed to patch trade alert preferences");
    throw new DatabaseError("Failed to update alert preferences");
  }
}

/** Sets a new password hash and records when it changed (older sessions are refused from then on). */
export async function setPassword(id: string, passwordHash: string, changedAt: Date): Promise<User> {
  try {
    return await prisma.user.update({ where: { id }, data: { passwordHash, passwordChangedAt: changedAt } });
  } catch (error) {
    logger.error({ error, id }, "Failed to set password");
    throw new DatabaseError("Failed to update password");
  }
}

/** Sets (or replaces) the sign-in PIN and clears any wrong-PIN count or lock. */
export async function setPin(id: string, pinHash: string, setAt: Date): Promise<User> {
  try {
    return await prisma.user.update({ where: { id }, data: { pinHash, pinSetAt: setAt, pinFailedAttempts: 0, pinLockedUntil: null } });
  } catch (error) {
    logger.error({ error, id }, "Failed to set PIN");
    throw new DatabaseError("Failed to save the PIN");
  }
}

/** Removes the PIN (a password reset) - the panel then asks for a new one. */
export async function clearPin(id: string): Promise<void> {
  try {
    await prisma.user.update({ where: { id }, data: { pinHash: null, pinSetAt: null, pinFailedAttempts: 0, pinLockedUntil: null } });
  } catch (error) {
    logger.error({ error, id }, "Failed to clear PIN");
    throw new DatabaseError("Failed to clear the PIN");
  }
}

/**
 * Counts one wrong PIN (atomically, so parallel guesses all count). On reaching `maxAttempts` the PIN locks until
 * `lockUntil` and the count starts again. Returns the new count and the lock, if any.
 */
export async function recordPinFailure(id: string, maxAttempts: number, lockUntil: Date): Promise<{ attempts: number; lockedUntil: Date | null }> {
  try {
    const { pinFailedAttempts } = await prisma.user.update({ where: { id }, data: { pinFailedAttempts: { increment: 1 } }, select: { pinFailedAttempts: true } });
    if (pinFailedAttempts < maxAttempts) return { attempts: pinFailedAttempts, lockedUntil: null };
    await prisma.user.update({ where: { id }, data: { pinFailedAttempts: 0, pinLockedUntil: lockUntil } });
    return { attempts: pinFailedAttempts, lockedUntil: lockUntil };
  } catch (error) {
    logger.error({ error, id }, "Failed to record a wrong PIN");
    throw new DatabaseError("Failed to check the PIN");
  }
}

/** A right PIN: the wrong-PIN count starts again. */
export async function clearPinFailures(id: string): Promise<void> {
  try {
    await prisma.user.update({ where: { id }, data: { pinFailedAttempts: 0, pinLockedUntil: null } });
  } catch (error) {
    logger.error({ error, id }, "Failed to reset the wrong-PIN count");
    throw new DatabaseError("Failed to check the PIN");
  }
}
