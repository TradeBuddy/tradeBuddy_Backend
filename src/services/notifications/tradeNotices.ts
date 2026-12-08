import { env } from "../../config/env.js";
import { STRATEGY_LABELS } from "../strategyCatalog.js";
import type { LockedTradeDto } from "../trackedTrade.service.js";
import { tradeEnteredMessage, tradeExitedMessage, type TradeForMessage } from "./messages.js";
import { notifyUserLater } from "./userNotifier.js";

/**
 * Confirms a buy or sell the user recorded (email + WhatsApp). Only for the user's own actions - the controller calls
 * it; the paper auto-pilot's simulated trades never send one. NOTIFY_TRADE_CONFIRMATIONS=false turns it off.
 */
export function confirmTradeRecorded(userId: string, trade: LockedTradeDto, side: "ENTRY" | "EXIT"): void {
  if (!env.notifications.tradeConfirmations) return;
  const subject: TradeForMessage = {
    id: trade.id,
    underlyingSymbol: trade.underlyingSymbol,
    strategyLabel: STRATEGY_LABELS[trade.strategy] ?? trade.strategy,
    lotSize: trade.lotSize,
    legs: trade.legs,
  };
  if (side === "ENTRY") {
    if (trade.tradeState !== "ENTERED" || !trade.entryFills?.length) return; // locked as an idea - nothing was bought
    notifyUserLater(userId, tradeEnteredMessage(subject, trade.entryFills, trade.lots));
    return;
  }
  const exit = trade.exits.at(-1);
  if (!exit) return;
  notifyUserLater(
    userId,
    tradeExitedMessage(subject, exit, { closes: trade.tradeState === "EXITED", remainingLots: Math.max(0, trade.lots - trade.exitedLots), realizedTotal: trade.realizedPnl }),
  );
}
