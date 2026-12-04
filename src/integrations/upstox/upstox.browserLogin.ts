import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";
import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";

/**
 * Drives Upstox's own OAuth login page in a headless browser: mobile -> Get OTP
 * -> OTP (supplied later, from Telegram) -> PIN -> redirect to our redirect URI.
 * The redirect is intercepted in the browser and its `code`/`state` handed back,
 * so the caller finishes with the normal connectionService.handleCallback.
 *
 * Upstox publishes no stable contract for this page - if they change it, only
 * SELECTORS below should need updating. Run with UPSTOX_AUTO_LOGIN_HEADLESS=false
 * to watch it. Failures save a screenshot under storage/upstox-login/.
 */

const SELECTORS = {
  mobile: '#mobileNum, input[type="tel"]',
  getOtp: '#getOtp, button:has-text("Get OTP")',
  otp: '#otpNum, input[autocomplete="one-time-code"]',
  otpContinue: '#continueBtn, button:has-text("Continue")',
  pin: '#pinCode, input[type="password"]',
  pinContinue: '#pinContinueBtn, button:has-text("Continue")',
  error: '[role="alert"], [class*="error" i], [id*="error" i]',
} as const;

const STEP_TIMEOUT_MS = 20_000;
const SCREENSHOT_DIR = "storage/upstox-login";

export type OtpResult =
  | { ok: true; code: string; state: string }
  | { ok: false; reason: "OTP_REJECTED" | "PIN_REJECTED" | "FAILED"; message: string };

export interface UpstoxLoginSession {
  /** Enters the OTP, then the PIN. On OTP_REJECTED the session stays open for another try. */
  submitOtp(otp: string, pin: string): Promise<OtpResult>;
  close(): Promise<void>;
}

let browserPromise: Promise<Browser> | null = null;

async function getBrowser(): Promise<Browser> {
  if (!browserPromise) {
    // Loaded lazily so the server boots (and tests run) without Chromium installed.
    browserPromise = import("playwright").then(({ chromium }) => chromium.launch({ headless: env.upstoxAutoLogin.headless }));
    browserPromise.catch(() => {
      browserPromise = null;
    });
  }
  const browser = await browserPromise;
  if (!browser.isConnected()) {
    browserPromise = null;
    return getBrowser();
  }
  return browser;
}

export async function closeBrowser(): Promise<void> {
  const pending = browserPromise;
  browserPromise = null;
  if (pending) await (await pending.catch(() => null))?.close().catch(() => undefined);
}

async function visibleErrorText(page: Page): Promise<string> {
  const texts = await page.locator(SELECTORS.error).allInnerTexts().catch(() => [] as string[]);
  return texts.map((t) => t.trim()).filter(Boolean).join(" ").slice(0, 200);
}

async function screenshot(page: Page, label: string): Promise<void> {
  try {
    await mkdir(SCREENSHOT_DIR, { recursive: true });
    const file = path.join(SCREENSHOT_DIR, `${new Date().toISOString().replace(/[:.]/g, "-")}-${label}.png`);
    await page.screenshot({ path: file, fullPage: true });
    logger.warn({ file }, "Upstox browser login step failed - screenshot saved");
  } catch {
    // diagnostics only
  }
}

/** Opens the login page, enters the mobile number and requests the SMS OTP. Throws if the OTP field never appears. */
export async function startUpstoxLogin(loginUrl: string, mobile: string, label: string): Promise<UpstoxLoginSession> {
  const browser = await getBrowser();
  const context: BrowserContext = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(STEP_TIMEOUT_MS);

  let resolveRedirect!: (url: URL) => void;
  const redirected = new Promise<URL>((resolve) => (resolveRedirect = resolve));
  const redirectUri = env.upstox.redirectUri;
  // Catch the redirect to our callback in the browser itself - the server may
  // not be reachable at that URI from here (e.g. a localhost redirect URI).
  await context.route(
    (url) => url.href.startsWith(redirectUri),
    async (route) => {
      resolveRedirect(new URL(route.request().url()));
      await route.fulfill({ status: 200, contentType: "text/plain", body: "ok" });
    }
  );

  const close = async () => {
    await context.close().catch(() => undefined);
  };

  try {
    await page.goto(loginUrl, { waitUntil: "domcontentloaded" });
    await page.locator(SELECTORS.mobile).first().fill(mobile);
    await page.locator(SELECTORS.getOtp).first().click();
    await page.locator(SELECTORS.otp).first().waitFor({ state: "visible" });
  } catch (error) {
    const message = (await visibleErrorText(page)) || (error instanceof Error ? error.message : String(error));
    await screenshot(page, `${label}-mobile`);
    await close();
    throw new Error(`Upstox did not show the OTP step: ${message}`);
  }

  return {
    close,
    async submitOtp(otp: string, pin: string): Promise<OtpResult> {
      try {
        await page.locator(SELECTORS.otp).first().fill(otp);
        await page.locator(SELECTORS.otpContinue).first().click();

        const pinField = page.locator(SELECTORS.pin).first();
        const pinShown = await pinField.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS }).then(() => true, () => false);
        if (!pinShown) {
          const message = (await visibleErrorText(page)) || "Upstox did not accept the OTP";
          return { ok: false, reason: "OTP_REJECTED", message };
        }

        await pinField.fill(pin);
        // Some versions submit on the 6th digit; clicking is harmless if the button is gone.
        await page.locator(SELECTORS.pinContinue).first().click({ timeout: 3_000 }).catch(() => undefined);

        const url = await Promise.race([redirected, new Promise<null>((resolve) => setTimeout(() => resolve(null), STEP_TIMEOUT_MS))]);
        if (!url) {
          const message = (await visibleErrorText(page)) || "Upstox did not finish the login after the PIN";
          await screenshot(page, `${label}-pin`);
          return { ok: false, reason: "PIN_REJECTED", message };
        }

        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        if (!code || !state) {
          return { ok: false, reason: "FAILED", message: url.searchParams.get("error") ?? "Upstox redirect carried no code" };
        }
        return { ok: true, code, state };
      } catch (error) {
        await screenshot(page, `${label}-otp`);
        return { ok: false, reason: "FAILED", message: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}
