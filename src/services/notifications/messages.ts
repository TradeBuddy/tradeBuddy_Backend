import type { StrategyLegDto } from "../../models/strategy.model.js";
import type { Fill } from "../lockedTradeRules.js";
import { appLink, type UserMessage } from "./userNotifier.js";

/** The wording of account and trade messages (subscription ones are written where they're raised). */

export const rupees = (value: number) => `₹${Math.abs(value).toLocaleString("en-IN", { minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2 })}`;
const signedRupees = (value: number) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${rupees(value)}`;

/** "+919876543210" -> "ending in 3210" (where the country code ends can't be told from the digits alone). */
export const phoneEnding = (phone: string) => `ending in ${phone.replace(/\D/g, "").slice(-4)}`;

export function welcomeMessage(user: { phone: string | null; trialDays: number }): UserMessage {
  return {
    event: "WELCOME",
    subject: "Welcome to TradeBuddy - your account is ready",
    lines: [
      user.phone ? `Your registration is complete and your WhatsApp number ${phoneEnding(user.phone)} is verified. Account updates and alerts will come here and to this email.` : "Your registration is complete.",
      `Next, set your trading preferences and start your ${user.trialDays}-day free trial - every premium tool is included: the live Radar, opportunity analysis, option chain and trade tracking.`,
    ],
    cta: { label: "Open TradeBuddy", url: appLink("/onboarding/welcome") },
    footnote: "Didn't create this account? Reply to this email and we'll look into it.",
  };
}

/** The reset link on WhatsApp too (the email goes out separately, with its own wording). */
export function passwordResetMessage(link: string, ttlMinutes: number): UserMessage {
  return {
    event: "PASSWORD_RESET_LINK",
    subject: "Reset your TradeBuddy password",
    lines: [`We received a request to reset your password. The link works once and expires in ${ttlMinutes} minutes.`],
    cta: { label: "Choose a new password", url: link },
    footnote: "Didn't ask for this? Ignore it - your password stays the same. Never share this link.",
  };
}

export function passwordChangedMessage(): UserMessage {
  return {
    event: "PASSWORD_CHANGED",
    subject: "Your TradeBuddy password was changed",
    lines: ["The password for your account was just changed, and every other signed-in device was signed out."],
    cta: { label: "Wasn't you? Reset it now", url: appLink("/forgot-password") },
  };
}

// --- trades ----------------------------------------------------------------------------------------------------------

export interface TradeForMessage {
  id: string;
  underlyingSymbol: string;
  strategyLabel: string;
  lotSize: number;
  legs: StrategyLegDto[];
}

/** One line per order: "BUY 2 lots (100 qty) NIFTY 24500 CE @ ₹120.50" / "BUY 50 shares of RELIANCE @ ₹2,950". */
function orderLines(trade: TradeForMessage, fills: Fill[], lots: number, side: "ENTRY" | "EXIT"): string[] {
  return fills
    .map((fill) => {
      const leg = trade.legs[fill.index];
      if (!leg || leg.existingPosition) return null;
      const action = side === "ENTRY" ? leg.action : leg.action === "BUY" ? "SELL" : "BUY";
      const legLots = fill.lots ?? lots;
      const qty = legLots * trade.lotSize;
      const what = leg.optionType === "EQ" ? `${qty} share${qty === 1 ? "" : "s"} of ${trade.underlyingSymbol}` : `${legLots} lot${legLots === 1 ? "" : "s"} (${qty} qty) ${leg.symbol}`;
      return `${action} ${what} @ ${rupees(fill.price)}`;
    })
    .filter((line): line is string => line !== null);
}

const isStock = (trade: TradeForMessage) => trade.legs.every((leg) => leg.optionType === "EQ");

export function tradeEnteredMessage(trade: TradeForMessage, fills: Fill[], lots: number): UserMessage {
  const orders = orderLines(trade, fills, lots, "ENTRY");
  const bought = isStock(trade) && trade.legs.every((leg) => leg.action === "BUY");
  return {
    event: "TRADE_ENTERED",
    subject: bought ? `Purchase recorded: ${trade.underlyingSymbol}` : `Position opened: ${trade.underlyingSymbol} ${trade.strategyLabel}`,
    lines: [
      `You recorded this ${bought ? "purchase" : "position"}${isStock(trade) ? "" : ` (${trade.strategyLabel})`}:`,
      ...orders,
      "TradeBuddy is now monitoring it and will alert you on its exit plan.",
    ],
    cta: { label: "View the trade", url: appLink(`/trades/${trade.id}`) },
    footnote: "TradeBuddy records trades you place with your broker - it doesn't place orders for you. If this doesn't match your broker, correct it on the trade page.",
  };
}

export function tradeExitedMessage(
  trade: TradeForMessage,
  exit: { fills: Fill[]; lots: number; net: number },
  after: { closes: boolean; remainingLots: number; realizedTotal: number | null },
): UserMessage {
  const sold = isStock(trade) && trade.legs.every((leg) => leg.action === "BUY");
  const lines = [
    `You recorded this ${sold ? "sale" : "exit"}:`,
    ...orderLines(trade, exit.fills, exit.lots, "EXIT"),
    `P&L on this ${sold ? "sale" : "exit"}: ${signedRupees(exit.net)} after estimated charges.`,
  ];
  if (after.closes) lines.push(`The position is closed${after.realizedTotal !== null ? ` - total realised P&L ${signedRupees(after.realizedTotal)}` : ""}.`);
  else lines.push(`${after.remainingLots} lot${after.remainingLots === 1 ? "" : "s"} still open - TradeBuddy keeps monitoring ${after.remainingLots === 1 ? "it" : "them"}.`);
  return {
    event: "TRADE_EXITED",
    subject: sold ? `Sale recorded: ${trade.underlyingSymbol}` : `Position ${after.closes ? "closed" : "partly closed"}: ${trade.underlyingSymbol} ${trade.strategyLabel}`,
    lines,
    cta: { label: "View the trade", url: appLink(`/trades/${trade.id}`) },
  };
}
