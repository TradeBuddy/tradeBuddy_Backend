import { prisma } from "../config/database.js";
import { DatabaseError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

export async function findUserState(userId: string) {
  try {
    return await prisma.user.findUnique({
      where: { id: userId },
      select: { onboardingStatus: true, onboardingStep: true, settingsCompleted: true, pinHash: true },
    });
  } catch (error) { logger.error({ error, userId }, "Failed to fetch onboarding state"); throw new DatabaseError("Failed to fetch onboarding state"); }
}

export async function updateUserState(userId: string, data: { onboardingStatus?: "NOT_STARTED" | "IN_PROGRESS" | "COMPLETED"; onboardingStep?: "WELCOME" | "SUBSCRIPTION" | "UPSTOX_CONNECTION" | "SETTINGS" | "COMPLETED"; settingsCompleted?: boolean; termsAcceptedAt?: Date; termsVersion?: string }) {
  try { return await prisma.user.update({ where: { id: userId }, data }); }
  catch (error) { logger.error({ error, userId }, "Failed to update onboarding state"); throw new DatabaseError("Failed to update onboarding state"); }
}
