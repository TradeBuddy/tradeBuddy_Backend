import { prisma } from "../config/database.js";

/** Forgot-password links. Rows hold only the token's SHA-256. */

export function createToken(data: { userId: string; tokenHash: string; expiresAt: Date }) {
  return prisma.passwordResetToken.create({ data });
}

export function findByHash(tokenHash: string) {
  return prisma.passwordResetToken.findUnique({ where: { tokenHash }, include: { user: { select: { id: true, email: true, name: true, phone: true, phoneVerifiedAt: true } } } });
}

/** The account's links created since `since`, newest first. */
export function recentForUser(userId: string, since: Date) {
  return prisma.passwordResetToken.findMany({ where: { userId, createdAt: { gte: since } }, orderBy: { createdAt: "desc" } });
}

/** Uses a link - only if it is still unused and unexpired, so two submissions can't both succeed. True when claimed. */
export async function claim(id: string, now: Date): Promise<boolean> {
  const { count } = await prisma.passwordResetToken.updateMany({ where: { id, usedAt: null, expiresAt: { gt: now } }, data: { usedAt: now } });
  return count === 1;
}

/** Retires every other unused link of the account (only the newest link, or none after a reset, works). */
export function retireOthers(userId: string, keepId: string | null, now: Date) {
  return prisma.passwordResetToken.updateMany({ where: { userId, usedAt: null, ...(keepId ? { id: { not: keepId } } : {}) }, data: { usedAt: now } });
}
