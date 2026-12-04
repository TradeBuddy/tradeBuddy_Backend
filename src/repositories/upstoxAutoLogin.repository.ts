import type { UpstoxAutoLogin } from "@prisma/client";
import { prisma } from "../config/database.js";

export function findByUserId(userId: string): Promise<UpstoxAutoLogin | null> {
  return prisma.upstoxAutoLogin.findUnique({ where: { userId } });
}

export function findByChatId(telegramChatId: string): Promise<UpstoxAutoLogin | null> {
  return prisma.upstoxAutoLogin.findUnique({ where: { telegramChatId } });
}

export function findByLinkCode(telegramLinkCode: string): Promise<UpstoxAutoLogin | null> {
  return prisma.upstoxAutoLogin.findUnique({ where: { telegramLinkCode } });
}

/** Enabled and linked to a Telegram chat - who the morning job messages. */
export function findReady(): Promise<UpstoxAutoLogin[]> {
  return prisma.upstoxAutoLogin.findMany({ where: { enabled: true, telegramChatId: { not: null } } });
}

export function saveCredentials(params: {
  userId: string;
  mobileEnc: string;
  pinEnc: string;
  mobileLast4: string;
}): Promise<UpstoxAutoLogin> {
  const data = { mobileEnc: params.mobileEnc, pinEnc: params.pinEnc, mobileLast4: params.mobileLast4, enabled: true, lastError: null };
  return prisma.upstoxAutoLogin.upsert({ where: { userId: params.userId }, create: { userId: params.userId, ...data }, update: data });
}

export function setLinkCode(userId: string, code: string, expiresAt: Date): Promise<UpstoxAutoLogin> {
  return prisma.upstoxAutoLogin.update({ where: { userId }, data: { telegramLinkCode: code, telegramLinkExpiresAt: expiresAt } });
}

/** Ties the chat to this user - unlinking it from anyone else first, since one chat can drive one account. */
export async function linkChat(userId: string, telegramChatId: string): Promise<UpstoxAutoLogin> {
  const [, row] = await prisma.$transaction([
    prisma.upstoxAutoLogin.updateMany({ where: { telegramChatId, NOT: { userId } }, data: { telegramChatId: null } }),
    prisma.upstoxAutoLogin.update({
      where: { userId },
      data: { telegramChatId, telegramLinkCode: null, telegramLinkExpiresAt: null },
    }),
  ]);
  return row;
}

export function recordResult(userId: string, result: string, error: string | null, extra: { enabled?: boolean } = {}): Promise<UpstoxAutoLogin> {
  return prisma.upstoxAutoLogin.update({
    where: { userId },
    data: { lastResult: result, lastError: error, lastAttemptAt: new Date(), ...extra },
  });
}

export function setEnabled(userId: string, enabled: boolean): Promise<UpstoxAutoLogin> {
  return prisma.upstoxAutoLogin.update({ where: { userId }, data: { enabled } });
}

export async function remove(userId: string): Promise<void> {
  await prisma.upstoxAutoLogin.deleteMany({ where: { userId } });
}
