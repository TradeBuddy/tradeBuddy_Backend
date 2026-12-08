import { createHash, randomBytes } from "node:crypto";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { BadRequestError, UnauthorizedError } from "../utils/errors.js";
import { hashPassword, verifyPassword } from "../utils/password.js";
import { signAuthToken } from "../utils/jwt.js";
import * as userRepository from "../repositories/user.repository.js";
import * as resetRepository from "../repositories/passwordReset.repository.js";
import { sendMail } from "./mail.service.js";
import { deliver } from "./notifications/userNotifier.js";
import { passwordChangedMessage, passwordResetMessage } from "./notifications/messages.js";
import { noteSessionCutoff } from "./sessionRevocation.js";
import type { AuthResponse } from "../models/auth.model.js";

/**
 * Forgot password: a single-use link, valid for RESET_TTL_MINUTES, emailed to the account. The request answers the same
 * whether or not the email has an account, so it can't be used to find out who is registered. Setting a new password
 * (by link, or by changing it while signed in) signs out every other session.
 */

export const RESET_TTL_MINUTES = 30;
/** One email at most this often per account; repeated clicks in between are ignored. */
export const RESEND_GAP_MS = 60_000;
export const MAX_LINKS_PER_HOUR = 5;
export const FORGOT_PASSWORD_MESSAGE = "If an account exists for that email, we've sent a link to reset the password. It expires in 30 minutes.";
export const LINK_INVALID_MESSAGE = "This reset link has expired or has already been used. Ask for a new one.";

export const hashResetToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** "an****@example.com" - enough for the owner to recognise, not enough to give it away. */
export function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) return email;
  const shown = local.slice(0, Math.min(2, Math.max(1, local.length - 1)));
  return `${shown}${"*".repeat(Math.min(4, Math.max(1, local.length - shown.length)))}@${domain}`; // capped: no length hint
}

/** The link in the email. The token goes in the fragment, which browsers never send to a server or in a Referer. */
export const resetLink = (token: string) => `${env.frontendUrl}/reset-password#token=${token}`;

function resetEmail(name: string | null, link: string) {
  const hello = name ? `Hi ${name},` : "Hi,";
  const text = [
    hello,
    "",
    "We received a request to reset the password for your TradeBuddy account. Open this link to choose a new one:",
    "",
    link,
    "",
    `The link works once and expires in ${RESET_TTL_MINUTES} minutes. If you didn't ask for this, ignore this email - your password stays the same.`,
    "",
    "- TradeBuddy",
  ].join("\n");
  const html = `<p>${escapeHtml(hello)}</p>
<p>We received a request to reset the password for your TradeBuddy account.</p>
<p><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 18px;background:#2962ff;color:#fff;border-radius:8px;text-decoration:none;font-weight:700">Reset your password</a></p>
<p style="color:#555;font-size:13px">Or paste this link into your browser:<br>${escapeHtml(link)}</p>
<p style="color:#555;font-size:13px">The link works once and expires in ${RESET_TTL_MINUTES} minutes. If you didn't ask for this, ignore this email - your password stays the same.</p>`;
  return { subject: "Reset your TradeBuddy password", text, html };
}

function changedEmail(name: string | null) {
  const text = [
    name ? `Hi ${name},` : "Hi,",
    "",
    "The password for your TradeBuddy account was just changed, and every other signed-in device was signed out.",
    "",
    `If this wasn't you, reset your password straight away: ${env.frontendUrl}/forgot-password`,
    "",
    "- TradeBuddy",
  ].join("\n");
  return { subject: "Your TradeBuddy password was changed", text };
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/**
 * Emails a reset link if the address has an account (and it hasn't had one in the last minute, or five this hour).
 * Never reveals whether the account exists: the caller answers FORGOT_PASSWORD_MESSAGE either way.
 */
export async function requestPasswordReset(email: string, now = new Date()): Promise<"sent" | "no-account" | "throttled"> {
  const user = await userRepository.findByEmail(email.trim());
  if (!user) return "no-account";

  const recent = await resetRepository.recentForUser(user.id, new Date(now.getTime() - 60 * 60_000));
  if (recent[0] && now.getTime() - recent[0].createdAt.getTime() < RESEND_GAP_MS) return "throttled";
  if (recent.length >= MAX_LINKS_PER_HOUR) {
    logger.warn({ userId: user.id }, "Password reset requested too often - no email sent");
    return "throttled";
  }

  const token = randomBytes(32).toString("base64url");
  const row = await resetRepository.createToken({ userId: user.id, tokenHash: hashResetToken(token), expiresAt: new Date(now.getTime() + RESET_TTL_MINUTES * 60_000) });
  await resetRepository.retireOthers(user.id, row.id, now); // only the newest link works
  await sendMail({ to: user.email, ...resetEmail(user.name, resetLink(token)) });
  // The same link on the account's verified WhatsApp number (the email above keeps its own wording).
  void deliver(user, passwordResetMessage(resetLink(token), RESET_TTL_MINUTES), { email: false });
  logger.info({ userId: user.id }, "Password reset link sent");
  return "sent";
}

async function liveToken(token: string, now: Date) {
  const row = await resetRepository.findByHash(hashResetToken(token));
  return row && !row.usedAt && row.expiresAt > now ? row : null;
}

/** Whether a link still works - lets the reset page say so before the user types a new password. */
export async function checkResetToken(token: string, now = new Date()): Promise<{ valid: true; email: string } | { valid: false }> {
  const row = await liveToken(token, now);
  return row ? { valid: true, email: maskEmail(row.user.email) } : { valid: false };
}

async function setNewPassword(user: { id: string; email: string; name: string | null; phone: string | null; phoneVerifiedAt: Date | null }, password: string, now: Date) {
  await userRepository.setPassword(user.id, await hashPassword(password), now);
  noteSessionCutoff(user.id, now);
  await resetRepository.retireOthers(user.id, null, now);
  // A heads-up to the owner; the change stands even if this email fails.
  void sendMail({ to: user.email, ...changedEmail(user.name) }).catch((error) => logger.warn({ error, userId: user.id }, "Couldn't send the password-changed email"));
  void deliver(user, passwordChangedMessage(), { email: false });
}

/** Sets a new password from a reset link. The link is used up; every existing session is signed out. */
export async function resetPassword(token: string, password: string, now = new Date()): Promise<void> {
  const row = await liveToken(token, now);
  if (!row || !(await resetRepository.claim(row.id, now))) throw new BadRequestError(LINK_INVALID_MESSAGE);
  await setNewPassword(row.user, password, now);
  // Resetting the password is also how a forgotten PIN is recovered: the PIN goes, and a new one is set after sign-in.
  await userRepository.clearPin(row.userId);
  logger.info({ userId: row.userId }, "Password reset with a link");
}

/**
 * Changes the password of a signed-in user who knows the current one. Other sessions are signed out; this one gets a
 * fresh token (returned) so it carries on.
 */
export async function changePassword(userId: string, currentPassword: string, newPassword: string, now = new Date()): Promise<AuthResponse> {
  const user = await userRepository.findById(userId);
  if (!user) throw new UnauthorizedError("Account not found");
  if (!(await verifyPassword(currentPassword, user.passwordHash))) throw new BadRequestError("Your current password isn't right");
  if (currentPassword === newPassword) throw new BadRequestError("Choose a password different from your current one");
  await setNewPassword(user, newPassword, now);
  logger.info({ userId }, "Password changed");
  const token = signAuthToken({ userId: user.id, email: user.email, role: user.role });
  return { token, user: { id: user.id, email: user.email, name: user.name, role: user.role, hasAcknowledgedRisk: user.hasAcknowledgedRisk } };
}
