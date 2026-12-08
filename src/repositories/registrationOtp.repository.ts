import { Prisma, type RegistrationOtp, type User } from "@prisma/client";
import { prisma } from "../config/database.js";
import { ConflictError } from "../utils/errors.js";

/** Sign-ups waiting for their WhatsApp code - see registrationOtp.service.ts. */

export function create(data: Omit<RegistrationOtp, "attempts" | "sendCount" | "completedAt" | "createdAt">) {
  return prisma.registrationOtp.create({ data });
}

export function findById(id: string) {
  return prisma.registrationOtp.findUnique({ where: { id } });
}

export function remove(id: string) {
  return prisma.registrationOtp.deleteMany({ where: { id } });
}

/** Sign-ups for this number started since `since` (finished or not) - for the per-number send cap. */
export function recentForPhone(phone: string, since: Date) {
  return prisma.registrationOtp.findMany({ where: { phone, createdAt: { gte: since } }, select: { sendCount: true, lastSentAt: true } });
}

/** This person's newest attempt that can still be finished (same email and number), if any. */
export function findLivePending(email: string, phone: string, now: Date) {
  return prisma.registrationOtp.findFirst({
    where: { email, phone, completedAt: null, expiresAt: { gt: now } },
    orderBy: { createdAt: "desc" },
  });
}

/** Keeps an attempt's details in step with the form when it is submitted again (the password may have been retyped). */
export function updateDetails(id: string, data: { passwordHash: string; name: string | null }) {
  return prisma.registrationOtp.updateMany({ where: { id, completedAt: null }, data });
}

/** Ends this person's earlier unfinished attempts (same email and number), so only the newest code works. */
export function retirePending(email: string, phone: string, now: Date) {
  return prisma.registrationOtp.updateMany({
    where: { email, phone, completedAt: null, expiresAt: { gt: now } },
    data: { expiresAt: now, codeExpiresAt: now },
  });
}

/** Counts one guess - only while guesses remain, so parallel requests can't exceed the limit. True when counted. */
export async function countAttempt(id: string, maxAttempts: number): Promise<boolean> {
  const { count } = await prisma.registrationOtp.updateMany({
    where: { id, completedAt: null, attempts: { lt: maxAttempts } },
    data: { attempts: { increment: 1 } },
  });
  return count === 1;
}

/**
 * Puts a new code in place. `previousSentAt` makes it a compare-and-swap: of two resends at once, one wins.
 * True when replaced.
 */
export async function replaceCode(id: string, previousSentAt: Date, data: { codeHash: string; codeExpiresAt: Date; lastSentAt: Date }) {
  const { count } = await prisma.registrationOtp.updateMany({
    where: { id, completedAt: null, lastSentAt: previousSentAt },
    data: { ...data, attempts: 0, sendCount: { increment: 1 } },
  });
  return count === 1;
}

/** Undoes the resend bookkeeping when the message didn't go out, so the user can try again straight away. */
export function undoResend(id: string, previousSentAt: Date) {
  return prisma.registrationOtp.updateMany({ where: { id, completedAt: null }, data: { lastSentAt: previousSentAt, sendCount: { decrement: 1 } } });
}

/**
 * Finishes the sign-up: marks it used and creates the account in one transaction, so a code works once and a
 * failed create (email or number taken meanwhile) leaves the attempt as it was. Null when it was already used.
 */
export async function complete(row: RegistrationOtp, now: Date): Promise<User | null> {
  try {
    return await prisma.$transaction(async (tx) => {
      const { count } = await tx.registrationOtp.updateMany({
        where: { id: row.id, completedAt: null, expiresAt: { gt: now } },
        data: { completedAt: now, passwordHash: "" }, // the account has its own copy now
      });
      if (count !== 1) return null;
      return tx.user.create({
        data: { email: row.email, passwordHash: row.passwordHash, name: row.name ?? undefined, phone: row.phone, phoneVerifiedAt: now },
      });
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const target = String((error.meta?.target as string[] | string | undefined) ?? "");
      throw target.includes("phone")
        ? new ConflictError("This mobile number is already linked to another account")
        : new ConflictError("An account with this email already exists");
    }
    throw error;
  }
}

/** Drops attempts that lapsed before `before` (they hold a password hash, so they shouldn't linger). */
export function purgeExpired(before: Date) {
  return prisma.registrationOtp.deleteMany({ where: { expiresAt: { lt: before } } });
}
