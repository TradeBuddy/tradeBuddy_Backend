import { logger } from "../utils/logger.js";
import { env } from "../config/env.js";
import { ConflictError, UnauthorizedError } from "../utils/errors.js";
import { hashPassword, verifyPassword } from "../utils/password.js";
import { signAuthToken, verifyAuthTokenAllowExpired } from "../utils/jwt.js";
import { isSessionRevoked } from "./sessionRevocation.js";
import type { AuthResponse, LoginInput, RegisterInput, UpdatePreferencesInput } from "../models/auth.model.js";
import type { User } from "@prisma/client";
import * as userRepository from "../repositories/user.repository.js";
import type { AuthTokenPayload } from "../utils/jwt.js";
import { pinChallengeFor, type PinChallenge } from "./pin.service.js";

export async function register(input: RegisterInput): Promise<AuthResponse> {
  try {
    const existingUser = await userRepository.findByEmail(input.email);

    if (existingUser) {
      throw new ConflictError("An account with this email already exists");
    }

    const passwordHash = await hashPassword(input.password);
    const user = await userRepository.create({
      email: input.email,
      passwordHash,
      name: input.name,
    });

    const token = signAuthToken({ userId: user.id, email: user.email, role: user.role });

    return { token, user: { id: user.id, email: user.email, name: user.name, role: user.role, hasAcknowledgedRisk: user.hasAcknowledgedRisk } };
  } catch (error) {
    logger.error({ error, email: input.email }, "Failed to register user");
    throw error;
  }
}

/** The password step of signing in: a session, or - when the account has a PIN - a challenge for the PIN step. */
export async function login(input: LoginInput): Promise<AuthResponse | PinChallenge> {
  try {
    const user = await userRepository.findByEmail(input.email);

    if (!user) {
      throw new UnauthorizedError("Invalid email or password");
    }

    const isValidPassword = await verifyPassword(input.password, user.passwordHash);

    if (!isValidPassword) {
      throw new UnauthorizedError("Invalid email or password");
    }

    if (user.pinHash) return pinChallengeFor(user);

    const token = signAuthToken({ userId: user.id, email: user.email, role: user.role });

    return { token, user: { id: user.id, email: user.email, name: user.name, role: user.role, hasAcknowledgedRisk: user.hasAcknowledgedRisk } };
  } catch (error) {
    logger.error({ error, email: input.email }, "Failed to log in user");
    throw error;
  }
}

export async function updatePreferences(userId: string, input: UpdatePreferencesInput) {
  const { notifications, ...preferences } = input;
  const before = preferences.riskLevel ? await userRepository.findById(userId) : null;
  const user = await userRepository.updatePreferences(userId, {
    ...preferences,
    notifyReadyOpportunity: notifications?.readyOpportunity,
    notifyStatusChanged: notifications?.statusChanged,
    notifyConfidenceDropped: notifications?.confidenceDropped,
    notifyHighEventRisk: notifications?.highEventRisk,
  });
  // The radar list cached for the old settings (trader type, risk level, markets) must not outlive them.
  await import("./radar.service.js")
    .then(({ forgetPersonalizedSummary }) => forgetPersonalizedSummary(userId))
    .catch((error) => logger.warn({ error, userId }, "Could not drop the cached radar after a preference change"));
  if (before && before.riskLevel !== user.riskLevel) {
    // Locked trades are re-checked against the new profile (their legs are never changed).
    void import("./trackedTrade.service.js")
      .then(({ onRiskProfileChanged }) => onRiskProfileChanged(userId, before.riskLevel, user.riskLevel))
      .catch((error) => logger.warn({ error, userId }, "Could not re-check locked trades after a risk profile change"));
  }
  return toPreferences(user);
}

export async function getPreferences(userId: string) {
  const user = await userRepository.findById(userId);
  if (!user) throw new UnauthorizedError("User not found");
  return toPreferences(user);
}

function toPreferences(user: User) {
  return {
    riskLevel: user.riskLevel,
    traderType: user.traderType ?? null,
    preferredStrategies: user.preferredStrategies,
    preferredMarkets: user.preferredMarkets,
    minConfidence: user.minConfidence,
    maxRisk: user.maxRisk,
    accountCapital: user.accountCapital ?? null,
    maxRiskPerTradePercent: user.maxRiskPerTradePercent,
    /**
     * The most one trade may risk at each risk level (MAX_LOSS_PER_TRADE_*). The per-trade budget the radar sizes with
     * is min(accountCapital x maxRiskPerTradePercent%, the cap for the user's level) - sent so Preferences shows the
     * same number the server enforces.
     */
    perTradeLossCaps: {
      CONSERVATIVE: env.risk.maxLossPerTradeConservative,
      MODERATE: env.risk.maxLossPerTradeModerate,
      AGGRESSIVE: env.risk.maxLossPerTradeAggressive,
    },
    explanationDetail: user.explanationDetail,
    notifications: {
      readyOpportunity: user.notifyReadyOpportunity,
      statusChanged: user.notifyStatusChanged,
      confidenceDropped: user.notifyConfidenceDropped,
      highEventRisk: user.notifyHighEventRisk,
    },
  };
}

/** PRD §33: records that this user has seen and accepted the risk disclaimer - a compliance artifact, not just a UI dismissal. */
export async function acknowledgeRisk(userId: string): Promise<{ hasAcknowledgedRisk: boolean; riskAcknowledgedAt: string }> {
  const user = await userRepository.acknowledgeRisk(userId);
  return {
    hasAcknowledgedRisk: user.hasAcknowledgedRisk,
    riskAcknowledgedAt: (user.riskAcknowledgedAt ?? new Date()).toISOString(),
  };
}

/**
 * Refreshes an access token using a refresh token.
 * Accepts a refresh token (Bearer token or raw string) from the request body,
 * decodes it to identify the user, and issues a new access token.
 *
 * @param refreshToken - The refresh token (access token about to expire) or raw JWT string
 * @returns { AuthResponse } - New access token and user data
 */
export async function refreshAuthToken(refreshToken: string): Promise<AuthResponse> {
  let payload: AuthTokenPayload;

  try {
    // The signature must be ours; only the expiry is waived (refreshing a session that lapsed). Decoding without
    // verifying - as this once did - let anyone mint a session for any user id.
    payload = verifyAuthTokenAllowExpired(refreshToken);
  } catch (error) {
    logger.warn({ error }, "Refused to refresh an auth token");
    throw new UnauthorizedError("Invalid or expired refresh token");
  }

  const { userId } = payload;
  if (await isSessionRevoked(userId, payload.iat)) throw new UnauthorizedError("Your password was changed - please sign in again");

  // Look up the user to ensure they still exist and build the response user
  const user = await userRepository.findById(userId);
  if (!user) {
    throw new UnauthorizedError("User not found");
  }

  const newToken = signAuthToken({ userId: user.id, email: user.email, role: user.role });

  return {
    token: newToken,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      hasAcknowledgedRisk: user.hasAcknowledgedRisk,
    },
  };
}
