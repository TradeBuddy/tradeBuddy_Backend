import { NotFoundError } from "../utils/errors.js";
import * as onboardingRepository from "../repositories/onboarding.repository.js";
import * as connectionRepository from "../repositories/connection.repository.js";
import * as strategyConfigRepository from "../repositories/strategyConfig.repository.js";
import { strategyTypes } from "../models/auth.model.js";
import { env } from "../config/env.js";
import * as subscriptionRepository from "../repositories/subscription.repository.js";
import { getAccess } from "./subscription/subscription.service.js";
import { getCentralStatus } from "./liveAccess.service.js";

const labels: Record<string, { title: string; description: string }> = {
  LONG_CALL: { title: "Long Call", description: "Bullish with limited downside" }, LONG_PUT: { title: "Long Put", description: "Bearish with limited downside" },
  BULL_CALL_SPREAD: { title: "Bull Call Spread", description: "Defined-risk bullish spread" }, BEAR_PUT_SPREAD: { title: "Bear Put Spread", description: "Defined-risk bearish spread" },
  BULL_PUT_SPREAD: { title: "Bull Put Spread", description: "Bullish credit spread" }, BEAR_CALL_SPREAD: { title: "Bear Call Spread", description: "Bearish credit spread" },
  LONG_STRADDLE: { title: "Long Straddle", description: "Profit from a large move either way" }, LONG_STRANGLE: { title: "Long Strangle", description: "Lower-cost volatility strategy" },
  SHORT_STRADDLE: { title: "Short Straddle", description: "Range-bound premium strategy" }, SHORT_STRANGLE: { title: "Short Strangle", description: "Wide range premium strategy" },
  IRON_CONDOR: { title: "Iron Condor", description: "Defined-risk range strategy" }, IRON_BUTTERFLY: { title: "Iron Butterfly", description: "Defined-risk neutral strategy" },
  BUTTERFLY: { title: "Butterfly", description: "Target a precise price range" }, CALENDAR_SPREAD: { title: "Calendar Spread", description: "Time-decay driven, same strike" },
  PUT_BUTTERFLY: { title: "Put Butterfly", description: "Target a price range below spot" }, DIAGONAL_SPREAD: { title: "Diagonal Spread", description: "Directional time-decay spread across expiries" },
  CALL_RATIO_SPREAD: { title: "Call Ratio Spread", description: "Mildly bullish, unlimited upside risk" }, PUT_RATIO_SPREAD: { title: "Put Ratio Spread", description: "Mildly bearish, large downside risk" },
  CALL_BACKSPREAD: { title: "Call Backspread", description: "Profit from a strong rally" }, PUT_BACKSPREAD: { title: "Put Backspread", description: "Profit from a sharp fall" },
  COVERED_CALL: { title: "Covered Call", description: "Earn premium on shares you hold" }, PROTECTIVE_PUT: { title: "Protective Put", description: "Insure shares you hold" },
  COLLAR: { title: "Collar", description: "Protect held shares, funded by capping upside" },
};

/**
 * Whether the user has chosen a plan (free trial or paid) - or doesn't need to: subscriptions not enforced
 * (SUBSCRIPTIONS_ENFORCED) or an admin. While false, onboarding stops at the SUBSCRIPTION step.
 */
async function hasPlan(userId: string): Promise<boolean> {
  if (!env.subscriptions.enforce) return true;
  if ((await getAccess(userId)).active) return true;
  return (await subscriptionRepository.findUser(subscriptionRepository.client(), userId))?.role === "ADMIN";
}

async function dto(userId: string) {
  let state = await onboardingRepository.findUserState(userId);
  if (!state) throw new NotFoundError("User not found");
  const planChosen = await hasPlan(userId);
  const pinSet = Boolean(state.pinHash);
  // Users have no Upstox step - live data comes from the central (admin) account. The plan step is done once a
  // trial or plan is active (or isn't needed); a user still parked on the old UPSTOX_CONNECTION step moves on too.
  if ((state.onboardingStep === "SUBSCRIPTION" && planChosen) || state.onboardingStep === "UPSTOX_CONNECTION") {
    await onboardingRepository.updateUserState(userId, { onboardingStep: "SETTINGS" });
    state = await onboardingRepository.findUserState(userId);
  }
  const onboardingStep =
    state!.onboardingStatus === "IN_PROGRESS" && state!.onboardingStep !== "WELCOME" && !pinSet
      ? ("SECURITY_PIN" as const)
      : state!.onboardingStep;
  const connection = await connectionRepository.findActiveByUserId(userId);
  const centralLiveData = (await getCentralStatus()).connected;
  return {
    onboardingStatus: state!.onboardingStatus,
    onboardingStep,
    pinSet,
    upstoxConnectionStatus: connection?.status ?? "NOT_CONNECTED",
    /** The central Upstox account is connected, so this user gets live data without connecting their own. */
    centralLiveData,
    settingsCompleted: state!.settingsCompleted,
    /** Subscriptions are enforced: the app needs a trial or a plan before the dashboard. */
    subscriptionRequired: env.subscriptions.enforce,
    /** A trial or plan is active (or none is needed). */
    subscriptionActive: planChosen,
  };
}

export const getState = dto;
export async function getStrategies() { const config = await strategyConfigRepository.getDefaultConfig(); const enabled = config?.enabledStrategies ?? [...strategyTypes]; return enabled.filter(value => value in labels).map(value => ({ value, ...labels[value]! })); }
export async function start(userId: string, termsVersion?: string) {
  // First the plan (trial or paid) when subscriptions are enforced and none is active yet, then preferences.
  const onboardingStep = (await hasPlan(userId)) ? "SETTINGS" : "SUBSCRIPTION";
  // The Terms of Use / Privacy Policy acceptance is recorded with the version (policy date) the user agreed to.
  const terms = termsVersion ? { termsAcceptedAt: new Date(), termsVersion } : {};
  await onboardingRepository.updateUserState(userId, { onboardingStatus: "IN_PROGRESS", onboardingStep, ...terms });
  return dto(userId);
}
export async function skip(userId: string) {
  // Skipping setup must never skip the required subscription step.
  if (!await hasPlan(userId)) {
    await onboardingRepository.updateUserState(userId, { onboardingStatus: "IN_PROGRESS", onboardingStep: "SUBSCRIPTION" });
    return dto(userId);
  }
  await onboardingRepository.updateUserState(userId, { onboardingStatus: "COMPLETED", onboardingStep: "COMPLETED" });
  return dto(userId);
}
export async function completeSettings(userId: string) { await onboardingRepository.updateUserState(userId, { onboardingStatus: "COMPLETED", onboardingStep: "COMPLETED", settingsCompleted: true }); return dto(userId); }
