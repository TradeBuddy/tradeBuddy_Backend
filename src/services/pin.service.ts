import jwt from "jsonwebtoken";
import type { User } from "@prisma/client";
import { env } from "../config/env.js";
import { AppError, BadRequestError, UnauthorizedError } from "../utils/errors.js";
import { hashPassword, verifyPassword } from "../utils/password.js";
import { signAuthToken } from "../utils/jwt.js";
import { logger } from "../utils/logger.js";
import type { AuthResponse } from "../models/auth.model.js";
import * as userRepository from "../repositories/user.repository.js";
import { isSessionRevoked } from "./sessionRevocation.js";

/**
 * The 4-digit sign-in PIN. Once set, signing in takes the password and then the PIN: the password step answers with
 * a short-lived PIN challenge (no session), and only the right PIN turns that into a session. Wrong PINs - at sign-in
 * or when changing it - share one count; PIN_MAX_ATTEMPTS in a row lock the PIN for PIN_LOCK_MS. A forgotten PIN is
 * recovered by resetting the password, which clears it.
 */

export const PIN_LENGTH = 4;
export const PIN_MAX_ATTEMPTS = 5;
export const PIN_LOCK_MS = 15 * 60_000;
const CHALLENGE_TTL_SECONDS = 5 * 60;
const CHALLENGE_PURPOSE = "pin-login";
/** A different key from session tokens, so a challenge can never be used as a session (or the other way round). */
const challengeSecret = () => `${env.jwt.secret}:${CHALLENGE_PURPOSE}`;

export interface PinChallenge {
  pinRequired: true;
  /** Exchanged with the PIN at /auth/login/pin. Valid for 5 minutes; it is not a session. */
  pinToken: string;
  pinLength: number;
  expiresAt: string;
  /** For the greeting on the PIN screen. */
  user: { name: string | null; email: string };
}

export interface PinStatus {
  pinSet: boolean;
  pinSetAt: string | null;
  pinLength: number;
  /** While too many wrong PINs keep it locked. */
  lockedUntil: string | null;
}

class PinLockedError extends AppError {
  constructor(lockedUntil: Date, now: Date) {
    const retryAfterSeconds = Math.max(1, Math.ceil((lockedUntil.getTime() - now.getTime()) / 1000));
    const minutes = Math.ceil(retryAfterSeconds / 60);
    super(
      `Too many wrong PINs. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}, or reset your password to set a new PIN.`,
      429,
      "PIN_LOCKED",
      { lockedUntil: lockedUntil.toISOString(), retryAfterSeconds },
    );
  }
}

const SEQUENCE = "01234567890";
const REVERSE = "09876543210";

/** Why a PIN is too easy to guess, or null. Same digit repeated (1111) and straight runs (1234, 4321) are refused. */
export function weakPinReason(pin: string): string | null {
  if (/^(\d)\1+$/.test(pin)) return "Don't use the same digit for every position - pick something harder to guess";
  if (SEQUENCE.includes(pin) || REVERSE.includes(pin)) return "Don't use a run of digits like 1234 - pick something harder to guess";
  return null;
}

export function sessionFor(user: User): AuthResponse {
  const token = signAuthToken({ userId: user.id, email: user.email, role: user.role });
  return { token, user: { id: user.id, email: user.email, name: user.name, role: user.role, hasAcknowledgedRisk: user.hasAcknowledgedRisk } };
}

export function pinChallengeFor(user: User, now = new Date()): PinChallenge {
  const pinToken = jwt.sign({ userId: user.id, purpose: CHALLENGE_PURPOSE }, challengeSecret(), { expiresIn: CHALLENGE_TTL_SECONDS });
  return {
    pinRequired: true,
    pinToken,
    pinLength: PIN_LENGTH,
    expiresAt: new Date(now.getTime() + CHALLENGE_TTL_SECONDS * 1000).toISOString(),
    user: { name: user.name, email: user.email },
  };
}

const challengeExpired = () =>
  new AppError("Your sign-in timed out - enter your email and password again.", 401, "PIN_CHALLENGE_EXPIRED");

/**
 * Checks a PIN against the account, counting a wrong one. Throws PIN_LOCKED while locked (or when this guess locks
 * it), else `wrong(attemptsLeft)`.
 */
async function checkPin(user: User, pin: string, now: Date, wrong: (attemptsLeft: number) => AppError): Promise<void> {
  if (!user.pinHash) throw new BadRequestError("No PIN is set on this account");
  if (user.pinLockedUntil && user.pinLockedUntil > now) throw new PinLockedError(user.pinLockedUntil, now);
  if (await verifyPassword(pin, user.pinHash)) {
    if (user.pinFailedAttempts > 0 || user.pinLockedUntil) await userRepository.clearPinFailures(user.id);
    return;
  }
  const { attempts, lockedUntil } = await userRepository.recordPinFailure(user.id, PIN_MAX_ATTEMPTS, new Date(now.getTime() + PIN_LOCK_MS));
  if (lockedUntil) {
    logger.warn({ userId: user.id }, "PIN locked after too many wrong attempts");
    throw new PinLockedError(lockedUntil, now);
  }
  throw wrong(PIN_MAX_ATTEMPTS - attempts);
}

const attemptsCopy = (left: number) => `${left} attempt${left === 1 ? "" : "s"} left`;

/** Step 2 of signing in: the PIN challenge from the password step plus the right PIN gives a session. */
export async function completePinLogin(pinToken: string, pin: string, now = new Date()): Promise<AuthResponse> {
  let payload: { userId?: string; purpose?: string; iat?: number };
  try {
    payload = jwt.verify(pinToken, challengeSecret()) as typeof payload;
  } catch {
    throw challengeExpired();
  }
  if (payload.purpose !== CHALLENGE_PURPOSE || !payload.userId) throw challengeExpired();
  // A password reset or change since the password step: start again with the new password.
  if (await isSessionRevoked(payload.userId, payload.iat)) throw challengeExpired();
  const user = await userRepository.findById(payload.userId);
  if (!user || !user.pinHash) throw challengeExpired();

  await checkPin(user, pin, now, (left) =>
    new AppError(`That PIN isn't right - ${attemptsCopy(left)}.`, 401, "INVALID_PIN", { attemptsLeft: left }),
  );
  return sessionFor(user);
}

export async function pinStatus(userId: string, now = new Date()): Promise<PinStatus> {
  const user = await userRepository.findById(userId);
  if (!user) throw new UnauthorizedError("Account not found");
  return toStatus(user, now);
}

const toStatus = (user: User, now: Date): PinStatus => ({
  pinSet: Boolean(user.pinHash),
  pinSetAt: user.pinHash && user.pinSetAt ? user.pinSetAt.toISOString() : null,
  pinLength: PIN_LENGTH,
  lockedUntil: user.pinLockedUntil && user.pinLockedUntil > now ? user.pinLockedUntil.toISOString() : null,
});

/** Sets the PIN, or changes it - a change needs the current PIN (wrong ones count towards the lock). */
export async function setPin(userId: string, pin: string, currentPin: string | undefined, now = new Date()): Promise<PinStatus> {
  const user = await userRepository.findById(userId);
  if (!user) throw new UnauthorizedError("Account not found");
  const weak = weakPinReason(pin);
  if (weak) throw new BadRequestError(weak);
  if (user.pinHash) {
    if (!currentPin) throw new BadRequestError("Enter your current PIN to change it");
    // 400, not 401: a wrong PIN here must not look like an expired session to the panel.
    await checkPin(user, currentPin, now, (left) =>
      new AppError(`Your current PIN isn't right - ${attemptsCopy(left)}.`, 400, "INVALID_PIN", { attemptsLeft: left }),
    );
    if (currentPin === pin) throw new BadRequestError("Choose a PIN different from your current one");
  }
  const saved = await userRepository.setPin(user.id, await hashPassword(pin), now);
  logger.info({ userId, changed: Boolean(user.pinHash) }, user.pinHash ? "PIN changed" : "PIN set");
  return toStatus(saved, now);
}
