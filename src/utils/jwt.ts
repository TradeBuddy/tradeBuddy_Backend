import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import { UnauthorizedError } from "./errors.js";

export interface AuthTokenPayload {
  userId: string;
  email: string;
  role?: "USER" | "ADMIN";
  /** Issued-at, seconds - set by jsonwebtoken on every token we sign. */
  iat?: number;
}

/**
 * Signs an authentication JWT token.
 */
export function signAuthToken(payload: AuthTokenPayload): string {
  return jwt.sign(payload, env.jwt.secret, {
    expiresIn: env.jwt.expiresIn,
  } as jwt.SignOptions);
}

/**
 * Verifies an authentication JWT token.
 * Throws UnauthorizedError if the token is invalid or expired.
 */
export function verifyAuthToken(token: string): AuthTokenPayload {
  try {
    return jwt.verify(token, env.jwt.secret) as AuthTokenPayload;
  } catch {
    throw new UnauthorizedError("Invalid or expired token");
  }
}

/**
 * Verifies a token's signature but accepts it after it expired - for refreshing a session that lapsed. Unlike
 * decodeAuthToken, a token we didn't sign (forged, or "alg: none") is refused.
 */
export function verifyAuthTokenAllowExpired(token: string): AuthTokenPayload {
  try {
    return jwt.verify(token, env.jwt.secret, { ignoreExpiration: true }) as AuthTokenPayload;
  } catch {
    throw new UnauthorizedError("Invalid token");
  }
}

/**
 * Decodes a JWT token without verification. Never use it to decide who a caller is: anyone can write a payload.
 * Useful for refresh flows where the token may be expired
 * but we still need the payload to identify the user.
 */
export function decodeAuthToken(token: string): AuthTokenPayload {
  try {
    return jwt.decode(token) as AuthTokenPayload;
  } catch {
    throw new UnauthorizedError("Invalid token");
  }
}
