import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { RegistrationOtp } from "@prisma/client";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { AppError, ConflictError } from "../utils/errors.js";
import { hashPassword } from "../utils/password.js";
import { signAuthToken } from "../utils/jwt.js";
import type { AuthResponse, RegisterInput } from "../models/auth.model.js";
import * as userRepository from "../repositories/user.repository.js";
import * as otpRepository from "../repositories/registrationOtp.repository.js";
import { sendWhatsAppOtp, whatsappConfigured } from "./whatsapp.service.js";
import * as subscriptionRepository from "../repositories/subscription.repository.js";
import { deliver } from "./notifications/userNotifier.js";
import { welcomeMessage } from "./notifications/messages.js";

/**
 * Sign-up with a verified mobile number. Registering sends a 6-digit code to the number on WhatsApp; the account is
 * created only when the code comes back. Until then the details wait in RegistrationOtp.
 *
 * - A code works for OTP_TTL_MS and allows MAX_ATTEMPTS guesses; a new code (resend) replaces it and resets both.
 * - Resends wait RESEND_COOLDOWN_MS; one sign-up gets MAX_SENDS codes, one number PHONE_SENDS_PER_HOUR across sign-ups
 *   (each message costs money and lands on someone's phone). Per-IP limits are on the routes.
 * - The whole attempt lapses after SESSION_TTL_MS; the user then fills the form in again.
 */

export const OTP_LENGTH = 6;
export const OTP_TTL_MS = 5 * 60_000;
export const RESEND_COOLDOWN_MS = 30_000;
export const MAX_SENDS = 5;
export const MAX_ATTEMPTS = 5;
export const SESSION_TTL_MS = 30 * 60_000;
export const PHONE_SENDS_PER_HOUR = 10;

export interface RegistrationChallenge {
  verificationId: string;
  /** Masked - the client shows the number the user typed. */
  phone: string;
  channel: "whatsapp";
  /**
   * "server-log" only in development without WHATSAPP_* settings: nothing was sent, the code is in the backend's log.
   * The client says so, rather than leaving the user waiting for a message that will never come.
   */
  delivery: "whatsapp" | "server-log";
  codeLength: number;
  /** When the current code stops working. */
  codeExpiresAt: string;
  /** When "Resend code" may be used; null when no resends are left. */
  resendAvailableAt: string | null;
  resendsLeft: number;
}

class OtpError extends AppError {
  constructor(message: string, status: number, code: string, details?: Record<string, unknown>) {
    super(message, status, code, details);
  }
}

const sessionGone = () =>
  new OtpError("This sign-up has expired. Please fill in your details again.", 410, "REGISTRATION_EXPIRED");

export function generateOtp(): string {
  return String(randomInt(0, 10 ** OTP_LENGTH)).padStart(OTP_LENGTH, "0");
}

/** Keyed with the server secret: six digits alone would be trivial to reverse from a plain hash. */
export function hashOtp(verificationId: string, code: string): string {
  return createHmac("sha256", env.jwt.secret).update(`registration-otp:${verificationId}:${code}`).digest("hex");
}

function otpMatches(row: RegistrationOtp, code: string): boolean {
  const expected = Buffer.from(row.codeHash, "hex");
  const given = Buffer.from(hashOtp(row.id, code), "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** +919876543210 -> +91 ******3210 (the country code and last four only). */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/^\+/, "");
  const country = phone.startsWith("+91") ? "91" : digits.slice(0, Math.max(1, digits.length - 10));
  return `+${country} ${"*".repeat(Math.max(2, digits.length - country.length - 4))}${digits.slice(-4)}`;
}

function challengeFor(row: Pick<RegistrationOtp, "id" | "phone" | "codeExpiresAt" | "lastSentAt" | "sendCount" | "expiresAt">): RegistrationChallenge {
  const resendsLeft = Math.max(0, MAX_SENDS - row.sendCount);
  const resendAt = new Date(row.lastSentAt.getTime() + RESEND_COOLDOWN_MS);
  return {
    verificationId: row.id,
    phone: maskPhone(row.phone),
    channel: "whatsapp",
    delivery: !whatsappConfigured() && !env.isProduction ? "server-log" : "whatsapp",
    codeLength: OTP_LENGTH,
    codeExpiresAt: row.codeExpiresAt.toISOString(),
    resendAvailableAt: resendsLeft > 0 && resendAt < row.expiresAt ? resendAt.toISOString() : null,
    resendsLeft,
  };
}

async function checkPhoneBudget(phone: string, now: Date) {
  const recent = await otpRepository.recentForPhone(phone, new Date(now.getTime() - 60 * 60_000));
  const sent = recent.reduce((total, row) => total + row.sendCount, 0);
  if (sent >= PHONE_SENDS_PER_HOUR) {
    throw new OtpError("Too many codes have been sent to this number. Please try again in an hour.", 429, "OTP_PHONE_LIMIT");
  }
  const last = Math.max(0, ...recent.map((row) => row.lastSentAt.getTime()));
  const wait = Math.ceil((last + RESEND_COOLDOWN_MS - now.getTime()) / 1000);
  if (wait > 0) {
    throw new OtpError(`A code was just sent to this number. You can ask for another in ${wait}s.`, 429, "OTP_RESEND_COOLDOWN", { retryAfterSeconds: wait });
  }
}

/** Step 1 of sign-up: checks the details, then sends the code on WhatsApp. No account exists yet. */
export async function startRegistration(input: RegisterInput, now = new Date()): Promise<RegistrationChallenge> {
  if (await userRepository.findByEmail(input.email)) throw new ConflictError("An account with this email already exists");
  if (await userRepository.findByPhone(input.phone)) throw new ConflictError("This mobile number is already linked to another account");

  // Submitting the form again moments after a code went out (say, after "Back to your details") reuses that code
  // rather than refusing: the message is still on its way and the code still works.
  const pending = await otpRepository.findLivePending(input.email, input.phone, now);
  if (pending && now.getTime() < pending.lastSentAt.getTime() + RESEND_COOLDOWN_MS && pending.codeExpiresAt > now) {
    const name = input.name ?? null;
    await otpRepository.updateDetails(pending.id, { passwordHash: await hashPassword(input.password), name });
    return challengeFor(pending);
  }

  // Check the limits before retiring anything: a refused attempt must not cancel the code the user already has.
  await checkPhoneBudget(input.phone, now);
  await otpRepository.retirePending(input.email, input.phone, now);

  const id = randomBytes(18).toString("base64url");
  const code = generateOtp();
  const row = await otpRepository.create({
    id,
    email: input.email,
    phone: input.phone,
    name: input.name ?? null,
    passwordHash: await hashPassword(input.password),
    codeHash: hashOtp(id, code),
    lastSentAt: now,
    codeExpiresAt: new Date(now.getTime() + OTP_TTL_MS),
    expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
  });

  try {
    await sendWhatsAppOtp({ to: input.phone, code });
  } catch (error) {
    await otpRepository.remove(id).catch(() => undefined);
    throw error;
  }

  void otpRepository.purgeExpired(new Date(now.getTime() - 24 * 60 * 60_000)).catch((error) => logger.warn({ error }, "Could not purge lapsed sign-up codes"));
  return challengeFor({ ...row, sendCount: 1 });
}

/** "Resend code": a fresh code replaces the old one (which stops working) and the guess count starts over. */
export async function resendRegistrationCode(verificationId: string, now = new Date()): Promise<RegistrationChallenge> {
  const row = await otpRepository.findById(verificationId);
  if (!row || row.completedAt || row.expiresAt <= now) throw sessionGone();

  if (row.sendCount >= MAX_SENDS) {
    throw new OtpError("You've reached the limit for new codes. Please start the sign-up again later.", 429, "OTP_RESEND_LIMIT");
  }
  const wait = Math.ceil((row.lastSentAt.getTime() + RESEND_COOLDOWN_MS - now.getTime()) / 1000);
  if (wait > 0) {
    throw new OtpError(`Please wait ${wait}s before asking for a new code.`, 429, "OTP_RESEND_COOLDOWN", { retryAfterSeconds: wait });
  }
  // Other sign-ups for the same number count too; this one's own last send is already covered above.
  const others = await otpRepository.recentForPhone(row.phone, new Date(now.getTime() - 60 * 60_000));
  if (others.reduce((total, item) => total + item.sendCount, 0) >= PHONE_SENDS_PER_HOUR) {
    throw new OtpError("Too many codes have been sent to this number. Please try again in an hour.", 429, "OTP_PHONE_LIMIT");
  }

  const code = generateOtp();
  const codeExpiresAt = new Date(Math.min(now.getTime() + OTP_TTL_MS, row.expiresAt.getTime()));
  if (!(await otpRepository.replaceCode(row.id, row.lastSentAt, { codeHash: hashOtp(row.id, code), codeExpiresAt, lastSentAt: now }))) {
    throw new OtpError("A new code is already on its way.", 429, "OTP_RESEND_COOLDOWN", { retryAfterSeconds: Math.ceil(RESEND_COOLDOWN_MS / 1000) });
  }

  try {
    await sendWhatsAppOtp({ to: row.phone, code });
  } catch (error) {
    await otpRepository.undoResend(row.id, row.lastSentAt).catch(() => undefined);
    throw error;
  }
  return challengeFor({ ...row, codeExpiresAt, lastSentAt: now, sendCount: row.sendCount + 1 });
}

/** Step 2: the code from WhatsApp. Right code -> the account is created (number marked verified) and signed in. */
/** Registration done: a welcome by email and on the number just verified. Never holds up or fails the sign-up. */
async function sendWelcome(user: { id: string; email: string; name: string | null; phone: string | null; phoneVerifiedAt: Date | null }) {
  const settings = await subscriptionRepository.getSettings(subscriptionRepository.client()).catch(() => null);
  await deliver(user, welcomeMessage({ phone: user.phone, trialDays: settings?.trialDays ?? 7 }));
}

export async function verifyRegistration(verificationId: string, code: string, now = new Date()): Promise<AuthResponse> {
  const row = await otpRepository.findById(verificationId);
  if (!row || row.completedAt || row.expiresAt <= now) throw sessionGone();

  if (row.codeExpiresAt <= now) {
    throw new OtpError("This code has expired. Ask for a new one.", 400, "OTP_EXPIRED", { canResend: row.sendCount < MAX_SENDS });
  }
  if (row.attempts >= MAX_ATTEMPTS || !(await otpRepository.countAttempt(row.id, MAX_ATTEMPTS))) {
    throw new OtpError("Too many incorrect attempts. Ask for a new code.", 429, "OTP_ATTEMPTS_EXCEEDED", { canResend: row.sendCount < MAX_SENDS });
  }

  if (!otpMatches(row, code)) {
    const attemptsLeft = Math.max(0, MAX_ATTEMPTS - (row.attempts + 1));
    throw new OtpError(
      attemptsLeft > 0
        ? `That code isn't right. ${attemptsLeft} ${attemptsLeft === 1 ? "attempt" : "attempts"} left.`
        : "That code isn't right, and that was the last attempt. Ask for a new code.",
      400,
      "OTP_INVALID",
      { attemptsLeft, canResend: row.sendCount < MAX_SENDS }
    );
  }

  const user = await otpRepository.complete(row, now);
  if (!user) throw sessionGone();
  logger.info({ userId: user.id }, "Registered with a WhatsApp-verified mobile number");
  void sendWelcome(user);

  const token = signAuthToken({ userId: user.id, email: user.email, role: user.role });
  return { token, user: { id: user.id, email: user.email, name: user.name, role: user.role, hasAcknowledgedRisk: user.hasAcknowledgedRisk } };
}
