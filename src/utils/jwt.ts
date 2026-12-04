import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import { UnauthorizedError } from "./errors.js";

export interface AuthTokenPayload {
  userId: string;
  email: string;
  role?: "USER" | "ADMIN";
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
 * Decodes a JWT token without verification.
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
