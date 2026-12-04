import { verifyAuthToken } from "../utils/jwt.js";

/**
 * Browsers can't set an Authorization header on a websocket handshake, so the
 * frontend passes its JWT as `?token=`. Returns the user id, or null when the
 * token is missing/invalid/expired - the caller then rejects the upgrade.
 */
export function authenticateUpgrade(url: URL): string | null {
  const token = url.searchParams.get("token");

  if (!token) {
    return null;
  }

  try {
    return verifyAuthToken(token).userId;
  } catch {
    return null;
  }
}

/** Like authenticateUpgrade, with the role too - the market and radar feeds are for trader accounts only. */
export function upgradeIdentity(url: URL): { userId: string; role: string } | null {
  const token = url.searchParams.get("token");
  if (!token) return null;
  try {
    const payload = verifyAuthToken(token);
    return { userId: payload.userId, role: payload.role ?? "USER" };
  } catch {
    return null;
  }
}
