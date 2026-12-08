import { rm } from "node:fs/promises";
import path from "node:path";
import type { Client as WhatsAppClient } from "whatsapp-web.js";
import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";

/**
 * One WhatsApp Web session for the whole server, through whatsapp-web.js: a headless Chrome running WhatsApp Web,
 * linked to a WhatsApp account by scanning a QR code once (Admin > WhatsApp, or the QR printed in the server log).
 * The login is kept in WHATSAPP_WEB_SESSION_DIR, so restarts reconnect without a new scan.
 *
 * Only one process may use a session folder at a time (Chrome locks its profile) - run one backend per folder.
 * whatsapp-web.js is unofficial: WhatsApp may block a number that sends a lot of unsolicited messages, so link a
 * dedicated number, not a personal one.
 */

export type WhatsAppWebState = "DISABLED" | "STARTING" | "QR" | "AUTHENTICATING" | "READY" | "DISCONNECTED" | "FAILED";

export interface WhatsAppWebStatus {
  enabled: boolean;
  state: WhatsAppWebState;
  /** The linked account, once ready. */
  account: { number: string | null; name: string | null } | null;
  /** The latest QR code's raw text while waiting for a scan (it changes about every 20 seconds). */
  qr: string | null;
  error: string | null;
  since: string;
}

/** The two calls the code sender needs - what tests fake. */
export interface WhatsAppTransport {
  getNumberId(number: string): Promise<{ _serialized: string } | null>;
  sendMessage(chatId: string, content: string): Promise<unknown>;
}

const RESTART_MIN_MS = 15_000;
/** Starts in a row that failed before WhatsApp Web showed a QR code or opened - after this many, the saved login is cleared. */
const FAILED_STARTS_BEFORE_RESET = 2;
const CLIENT_ID = "tradebuddy";
const RESTART_MAX_MS = 5 * 60_000;

let client: WhatsAppClient | null = null;
let restartTimer: NodeJS.Timeout | null = null;
let restartDelay = RESTART_MIN_MS;
let stopping = false;
/** True while a start is loading the library, before `client` is set - so two starts can't make two browsers. */
let starting = false;
/** Bumped by every start and stop: a start that resumes after a newer start or a stop gives up. */
let startRun = 0;
/** Starts that failed in a row without ever reaching a QR code or READY. */
let failedStarts = 0;
const loadRealLibrary = async () => (await import("whatsapp-web.js")).default;
type WhatsAppLibrary = Awaited<ReturnType<typeof loadRealLibrary>>;
/** How the library is loaded - replaced in tests, so a test can never launch a real Chrome. */
let loadLibrary: () => Promise<WhatsAppLibrary> = loadRealLibrary;
/** Test-only: load this instead of whatsapp-web.js. */
export function useWhatsAppLibraryForTests(lib: unknown) {
  loadLibrary = async () => lib as WhatsAppLibrary;
}
let status: WhatsAppWebStatus = {
  enabled: env.whatsapp.enabled,
  state: env.whatsapp.enabled ? "STARTING" : "DISABLED",
  account: null,
  qr: null,
  error: null,
  since: new Date().toISOString(),
};

function update(next: Partial<WhatsAppWebStatus>) {
  status = { ...status, ...next, since: new Date().toISOString() };
}

export const whatsappWebStatus = (): WhatsAppWebStatus => ({ ...status, enabled: env.whatsapp.enabled });

/** The session when it can send right now, else null. */
export const readyTransport = (): WhatsAppTransport | null =>
  client && status.state === "READY" ? (client as unknown as WhatsAppTransport) : null;

async function printQr(qr: string) {
  try {
    const { default: qrcode } = await import("qrcode");
    const art = await qrcode.toString(qr, { type: "terminal", small: true });
    process.stdout.write(`\nWhatsApp: scan this with the phone that will send TradeBuddy codes (WhatsApp > Linked devices > Link a device), or open Admin > WhatsApp:\n${art}\n`);
  } catch (error) {
    logger.warn({ error }, "Could not print the WhatsApp QR code");
  }
}

/** Starts the session (no-op when WHATSAPP_WEB_ENABLED is off or it is already running). Never throws. */
export async function startWhatsAppWeb(): Promise<void> {
  if (!env.whatsapp.enabled) {
    update({ state: "DISABLED" });
    logger.info("WhatsApp Web is off (WHATSAPP_WEB_ENABLED) - sign-up codes are written to the log in development");
    return;
  }
  if (client || starting) return;
  installCrashGuard();
  stopping = false;
  starting = true;
  const run = ++startRun;
  update({ state: "STARTING", qr: null, error: null });

  let next: WhatsAppClient | null = null;
  try {
    const wweb = await loadLibrary();
    // Stopped (shutdown, restart) while the library loaded: don't open a browser nobody will close.
    if (run !== startRun || stopping) return;
    starting = false;
    const self: WhatsAppClient = new wweb.Client({
      authStrategy: new wweb.LocalAuth({ clientId: CLIENT_ID, dataPath: path.resolve(env.whatsapp.sessionDir) }),
      puppeteer: {
        headless: env.whatsapp.headless,
        executablePath: env.whatsapp.chromePath || undefined,
        // A page that stops answering fails the start after a minute (puppeteer's default is 3) - see failedStarts.
        protocolTimeout: 60_000,
        // Needed when the server runs as root or in a container; harmless elsewhere.
        args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
      },
    });
    next = self;
    client = self;
    // Events from a client that was already replaced or stopped must not touch the current one.
    const current = () => client === self && !stopping;

    self.on("qr", (qr: string) => {
      if (!current()) return;
      failedStarts = 0;
      update({ state: "QR", qr, account: null });
      void printQr(qr);
    });
    self.on("authenticated", () => current() && update({ state: "AUTHENTICATING", qr: null }));
    self.on("ready", () => {
      if (!current()) return;
      const wid = self.info?.wid?.user;
      update({ state: "READY", qr: null, error: null, account: { number: wid ? `+${wid}` : null, name: self.info?.pushname ?? null } });
      restartDelay = RESTART_MIN_MS;
      failedStarts = 0;
      logger.info({ number: wid ? `+${wid.slice(0, 2)}******${wid.slice(-4)}` : null }, "WhatsApp Web ready - sign-up codes will be sent from this account");
    });
    self.on("auth_failure", (message: string) => {
      if (!current()) return;
      logger.error({ message }, "WhatsApp Web login failed - link the account again");
      update({ state: "FAILED", error: `Login failed: ${message}`, account: null });
      scheduleRestart();
    });
    self.on("disconnected", (reason: string) => {
      if (!current()) return;
      if (reason === "LOGOUT") {
        // The phone unlinked this device (or WhatsApp ended the link). whatsapp-web.js recovers by itself: it clears the
        // saved login, reloads WhatsApp Web and shows a new QR code - all on this same page, right after this event.
        // Closing the browser here would pull the page out from under it (that crashed the server before).
        logger.warn("WhatsApp Web was logged out - scan the new QR code to link a number again");
        update({ state: "DISCONNECTED", error: "The phone unlinked this device - scan the new QR code to link it again", account: null });
        watchForQrAfterLogout(self);
        return;
      }
      // Any other reason: the library has already shut this client down - start a fresh one.
      logger.warn({ reason }, "WhatsApp Web disconnected");
      update({ state: "DISCONNECTED", error: `Disconnected: ${reason}`, account: null });
      scheduleRestart();
    });

    const launch = self.initialize();
    launches.set(self, launch);
    void launch.then(
      () => launches.delete(self),
      () => launches.delete(self),
    );
    await launch;
    if (current()) failedStarts = 0;
    // Replaced or stopped while it opened: whoever did that has closed (or is closing) it.
    if (!current()) await self.destroy().catch(() => undefined);
  } catch (error) {
    if (run === startRun) starting = false;
    // A client that was stopped or replaced meanwhile fails its initialize() - nothing to report or restart.
    if (stopping || (next && client !== next)) return;
    const message = error instanceof Error ? error.message : String(error);
    failedStarts += 1;
    // A saved login that WhatsApp Web no longer accepts leaves the page stuck on its /login screen before the QR code,
    // so every start times out the same way. Start the next one from a clean folder (it shows a new QR code): at once
    // when the page shows that, else after a few failures in a row.
    const reset = failedStarts >= FAILED_STARTS_BEFORE_RESET || stuckOnLoginScreen(next);
    logger.error({ error: message, failedStarts }, reset ? "WhatsApp Web could not start again - clearing the saved login so the next start shows a new QR code" : "WhatsApp Web could not start");
    update({ state: "FAILED", error: message });
    scheduleRestart({ clearSession: reset });
  }
}

const LOGOUT_RECOVERY_MS = 60_000;

/** After a logout whatsapp-web.js should show a new QR code; if it hasn't within a minute, start over cleanly. */
function watchForQrAfterLogout(loggedOut: WhatsAppClient) {
  setTimeout(() => {
    if (client !== loggedOut || stopping) return;
    if (status.state === "QR" || status.state === "AUTHENTICATING" || status.state === "READY") return;
    logger.warn("WhatsApp Web didn't show a new QR code after the logout - restarting it");
    scheduleRestart();
  }, LOGOUT_RECOVERY_MS).unref();
}

/**
 * whatsapp-web.js runs some of its own work in async event handlers that nothing awaits (e.g. reloading the page after
 * a logout); if Chrome or the page goes away mid-way, that rejection is unhandled and Node would exit - taking the
 * whole API down for a side feature. Those errors are logged and the session restarted instead. Rejections from
 * anywhere else are re-thrown, so they still stop the process exactly as before.
 */
let guardInstalled = false;
const fromWhatsAppWeb = (reason: unknown) => reason instanceof Error && /[\\/]whatsapp-web\.js[\\/]/.test(reason.stack ?? "");

function installCrashGuard() {
  if (guardInstalled) return;
  guardInstalled = true;
  process.on("unhandledRejection", (reason) => {
    if (!fromWhatsAppWeb(reason)) throw reason;
    logger.error({ error: (reason as Error).message }, "WhatsApp Web hit an internal error - the server keeps running");
    if (stopping) return;
    if (status.state !== "READY" && status.state !== "QR" && status.state !== "AUTHENTICATING") {
      update({ state: "FAILED", error: (reason as Error).message, account: null });
      scheduleRestart();
    }
  });
}

/** The page of a start that failed is WhatsApp Web's /login screen - what an expired saved login leads to. */
function stuckOnLoginScreen(c: WhatsAppClient | null): boolean {
  try {
    const page = (c as unknown as { pupPage?: { url(): string } } | null)?.pupPage;
    return Boolean(page && new URL(page.url()).pathname.startsWith("/login"));
  } catch {
    return false;
  }
}

/** Each client's initialize() - its browser launch - while it runs. */
const launches = new WeakMap<WhatsAppClient, Promise<unknown>>();
const hasBrowser = (c: WhatsAppClient) => Boolean((c as unknown as { pupBrowser?: unknown }).pupBrowser);

/**
 * Closes a client's browser, also one that is still launching. whatsapp-web.js's destroy() does nothing before the
 * browser exists, and the launch then finishes with nobody left to close it - every Reconnect / Start over / restart
 * pressed during a start left one more Chrome on the same session folder, and Chromes sharing a folder all hang.
 */
async function closeClient(c: WhatsAppClient) {
  const launch = launches.get(c);
  if (launch && !hasBrowser(c)) {
    let done = false;
    const browserUp = (async () => {
      while (!done && !hasBrowser(c)) await new Promise((resolve) => setTimeout(resolve, 100));
    })();
    await Promise.race([launch.catch(() => undefined), browserUp]);
    done = true;
  }
  await c.destroy().catch(() => undefined);
}

/** Restart and Unlink run one at a time: two at once would each start a browser on the same folder. */
let lifecycle: Promise<unknown> = Promise.resolve();
let queued = 0;
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  // Nothing running: start now (not a tick later), so it still catches a start that is loading the library.
  const run = queued === 0 ? work() : lifecycle.then(work, work);
  queued += 1;
  lifecycle = run.catch(() => undefined).finally(() => (queued -= 1));
  return run;
}

/** The folder LocalAuth keeps this server's login (the Chrome profile) in. */
const savedSessionDir = () => path.resolve(env.whatsapp.sessionDir, `session-${CLIENT_ID}`);

/** Deletes the saved login - only with its browser closed. The next start shows a new QR code. */
async function clearSavedSession() {
  failedStarts = 0;
  await rm(savedSessionDir(), { recursive: true, force: true }).catch((error) =>
    logger.warn({ error }, "Could not clear the saved WhatsApp Web login"),
  );
}

function scheduleRestart({ clearSession = false }: { clearSession?: boolean } = {}) {
  if (stopping || restartTimer) return;
  const old = client;
  client = null;
  const closed = old ? closeClient(old) : undefined;
  const delay = clearSession ? RESTART_MIN_MS : restartDelay;
  restartDelay = clearSession ? RESTART_MIN_MS : Math.min(RESTART_MAX_MS, restartDelay * 2);
  restartTimer = setTimeout(async () => {
    restartTimer = null;
    await closed;
    if (stopping) return;
    if (clearSession) await clearSavedSession();
    void startWhatsAppWeb();
  }, delay);
  restartTimer.unref();
}

/** Stops the session (server shutdown). The login stays saved. */
export async function stopWhatsAppWeb(): Promise<void> {
  stopping = true;
  starting = false;
  startRun++;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = null;
  restartDelay = RESTART_MIN_MS;
  const old = client;
  client = null;
  if (old) await closeClient(old);
}

/** Restarts the session, keeping the saved login (e.g. after the phone was offline for long). */
export function restartWhatsAppWeb(): Promise<WhatsAppWebStatus> {
  return oneAtATime(async () => {
    await stopWhatsAppWeb();
    restartDelay = RESTART_MIN_MS;
    void startWhatsAppWeb();
    return whatsappWebStatus();
  });
}

/**
 * Unlinks the account and starts over from a clean folder with a new QR code - to switch to another number, or to get
 * out of a saved login that no longer opens.
 */
export function relinkWhatsAppWeb(): Promise<WhatsAppWebStatus> {
  return oneAtATime(async () => {
    const old = client;
    if (old && status.state === "READY") await old.logout().catch((error) => logger.warn({ error }, "WhatsApp Web logout failed"));
    await stopWhatsAppWeb();
    await clearSavedSession();
    void startWhatsAppWeb();
    return whatsappWebStatus();
  });
}
