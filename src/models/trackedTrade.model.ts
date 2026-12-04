import { z } from "zod";
import { strategyTypeValues } from "./strategy.model.js";
import { webhookUrlProblem } from "../services/alertChannels.service.js";

/**
 * Inputs for locked trades, their alerts and the watchlist. Prices a user
 * types in are accepted only as USER_REPORTED fills on their own position -
 * never as market data, ownership or a basis for alerts on anyone else.
 */

const symbol = z.string().trim().min(1).max(30).transform((value) => value.toUpperCase());
const strategy = z.enum(strategyTypeValues as unknown as [string, ...string[]]);
/** Option lots, or shares for a stock lock. */
const lots = z.number().int().min(1).max(100_000);
const price = z.number().positive().max(10_000_000);
/** `lots` (entry only): lots actually filled on that leg, when only part of the strategy filled. */
const fills = z.array(z.object({ index: z.number().int().min(0).max(11), price, lots: z.number().int().min(0).max(100_000).optional() })).max(12);

export const lockTradeSchema = z
  .object({
    symbol,
    /** Required for STRATEGY and LEG locks (the leg is taken from this strategy). */
    strategy: strategy.optional(),
    /** STRATEGY (default) = the whole recommendation, LEG = one option leg of it, STOCK = the cash-equity setup. */
    kind: z.enum(["STRATEGY", "LEG", "STOCK"]).default("STRATEGY"),
    legIndex: z.number().int().min(0).max(11).optional(),
    lots: lots.optional(),
    /** What the user saw - refused with ENTRY_MOVED if the executable entry has moved >25% (unless confirmEntryMoved); >5% is noted on the lock. */
    expectedEntryPerUnit: z.number().positive().optional(),
    /** Contract identity shown when clicked; never accept a silently re-selected structure. */
    expectedLegs: z.array(z.object({
      action: z.enum(["BUY", "SELL"]),
      optionType: z.enum(["CE", "PE", "EQ"]),
      strike: z.number().nonnegative(),
      expiry: z.string().max(40),
    })).min(1).max(12).optional(),
    /** true = the user also says they placed it (one step "I took this trade"). */
    entered: z.boolean().optional(),
    /** With `entered`: the price the user got on each leg - without them, the current market entry is recorded. */
    fills: fills.optional(),
    /** With `entered`: record it even though it needs more than the capital set in the profile. */
    confirmOverCapital: z.boolean().optional(),
    /** Allow locking the current setup even if contracts shifted since viewing. */
    confirmChangedContracts: z.boolean().optional(),
    /** Allow locking at the current entry even though it moved >25% since viewing. */
    confirmEntryMoved: z.boolean().optional(),
  })
  .refine((input) => input.kind === "STOCK" || !!input.strategy, { message: "strategy is required", path: ["strategy"] })
  .refine((input) => input.kind !== "LEG" || input.legIndex !== undefined, { message: "legIndex is required for a leg lock", path: ["legIndex"] })
  .refine((input) => !input.fills?.length || input.entered === true, { message: "fills are only accepted when recording an entry", path: ["fills"] });

/** Without fills: LOCK = the prices recorded when the idea was locked, MARKET (default) = today's executable prices. */
export const enterTradeSchema = z.object({
  lots: lots.optional(),
  fills: fills.optional(),
  priceSource: z.enum(["LOCK", "MARKET"]).optional(),
  /** Record it even though it needs more than the capital set in the profile. */
  confirmOverCapital: z.boolean().optional(),
});
/** Recording the rest of a partially filled leg. */
export const legFillSchema = z.object({ lots, price });
export const legIndexParamSchema = z.object({ id: z.string().min(1).max(200), index: z.coerce.number().int().min(0).max(11) });
export const exitTradeSchema = z.object({ lots: lots.optional(), fills: fills.optional(), reason: z.string().trim().max(200).optional() });
export const closeTradeSchema = z.object({ reason: z.string().trim().max(200).optional() });
/** Roll / replace: close (or release) this one and lock the engine's current setup for the same strategy, linked. */
export const rollTradeSchema = z.object({ fills: fills.optional(), entered: z.boolean().optional(), confirmOverCapital: z.boolean().optional(), reason: z.string().trim().max(200).optional() });
export type RollTradeInput = z.infer<typeof rollTradeSchema>;

export const tradeRulesSchema = z
  .object({
    targetPnl: z.number().positive().max(100_000_000).nullable().optional(),
    protectArmPnl: z.number().positive().max(100_000_000).nullable().optional(),
    giveBackPercent: z.number().min(5).max(95).nullable().optional(),
    lossAlertPnl: z.number().negative().min(-100_000_000).nullable().optional(),
    expiryReminderHours: z.array(z.number().min(0.25).max(240)).max(8).nullable().optional(),
  })
  .strict();

export const LIST_FILTERS = ["ALL", "WATCHING", "ACTIVE", "HIGH", "MEDIUM", "LOW", "PROFIT_TARGET", "WEAKENING", "INVALID", "EXPIRY", "STALE", "PAUSED", "OPEN_POSITIONS", "CLOSED"] as const;
export const LIST_SORTS = ["latest", "pnl", "risk", "expiry", "confidence", "urgency"] as const;

export const listTradesQuerySchema = z.object({
  filter: z.enum(LIST_FILTERS).default("ALL"),
  sort: z.enum(LIST_SORTS).default("latest"),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const pageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

export const listAlertsQuerySchema = pageQuerySchema.extend({
  unreadOnly: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  since: z.string().datetime().optional(),
});

export const snoozeSchema = z.object({ minutes: z.number().int().min(5).max(24 * 60) });

const severity = z.enum(["INFO", "WARNING", "HIGH", "CRITICAL"]);
export const alertPrefsSchema = z
  .object({
    popupMinSeverity: severity.optional(),
    cooldownMinutes: z.number().int().min(1).max(240).optional(),
    scoreDropPoints: z.number().min(3).max(60).optional(),
    protectArmFraction: z.number().min(0.1).max(1).optional(),
    giveBackPercent: z.number().min(5).max(95).optional(),
    adverseMovePercent: z.number().min(0.2).max(20).optional(),
    ivChangePercent: z.number().min(5).max(200).optional(),
    maxSpreadPercent: z.number().min(1).max(100).optional(),
    staleAfterSeconds: z.number().int().min(15).max(600).optional(),
    bigMovePercent: z.number().min(5).max(100).optional(),
    sensitivity: z.enum(["LOW", "MEDIUM", "HIGH"]).optional(),
    confidenceDropPoints: z.number().min(3).max(60).optional(),
    maxAcceptableLoss: z.number().min(0).max(100_000_000).optional(),
    minRemainingRewardRisk: z.number().min(0.05).max(2).optional(),
    includeAlternatives: z.boolean().optional(),
    predictionPersistSeconds: z.number().int().min(0).max(1800).optional(),
    /** Opt this account into the paper auto-pilot (still gated by the server's AUTO_PILOT_ENABLED switch). */
    autoPilotEnabled: z.boolean().optional(),
    /** How auto-pilot decides: COMPUTED (the app's own analysis, no indicators) or INDICATOR (indicators only). */
    autoPilotMode: z.enum(["COMPUTED", "INDICATOR"]).optional(),
    /** Cap on concurrent auto-managed paper positions for this account (1-20). */
    autoPilotMaxPositions: z.number().int().min(1).max(20).optional(),
    /** Options Radar "What to buy now" BUY / SELL messages on Telegram / webhook. */
    radarSignalAlerts: z.boolean().optional(),
    channels: z
      .object({
        popup: z.literal(true),
        browser: z.boolean(),
        /** A Telegram chat id (number) or @channel name. */
        telegramChatId: z.string().trim().regex(/^(-?\d{1,20}|@[A-Za-z0-9_]{5,32})$/, "a Telegram chat id or @channel").nullable().optional(),
        webhookUrl: z.string().trim().max(500).refine((url) => webhookUrlProblem(url) === null, (url) => ({ message: `webhook URL ${webhookUrlProblem(url)}` })).nullable().optional(),
        externalMinSeverity: severity.optional(),
      })
      .optional(),
    legTargetPercent: z.number().min(5).max(500).optional(),
    legStopPercent: z.number().min(5).max(100).optional(),
    legStopPercentSold: z.number().min(10).max(500).optional(),
    protectConfirmMinutes: z.number().min(0).max(30).optional(),
    dailyLossLimit: z.number().min(0).max(100_000_000).nullable().optional(),
    dailyProfitGoal: z.number().min(0).max(100_000_000).nullable().optional(),
    trailPercentDebit: z.number().min(5).max(90).optional(),
    trailPercentCredit: z.number().min(5).max(90).optional(),
    dayTrailPercent: z.number().min(5).max(90).optional(),
    expiryReminderHours: z.array(z.number().min(0.25).max(240)).min(1).max(8).optional(),
  })
  .strict();

/** `reset: true` clears every override back to the risk-level defaults. */
export const updateAlertPrefsSchema = z.union([z.object({ reset: z.literal(true) }).strict(), alertPrefsSchema]);

export const watchlistAddSchema = z.object({ symbol, strategy: strategy.optional() });

export const idParamSchema = z.object({ id: z.string().min(1).max(200) });

export type LockTradeInput = z.infer<typeof lockTradeSchema>;
export type EnterTradeInput = z.infer<typeof enterTradeSchema>;
export type LegFillInput = z.infer<typeof legFillSchema>;
export type ExitTradeInput = z.infer<typeof exitTradeSchema>;
export type TradeRulesInput = z.infer<typeof tradeRulesSchema>;
export type ListTradesQuery = z.infer<typeof listTradesQuerySchema>;
export type ListAlertsQuery = z.infer<typeof listAlertsQuerySchema>;
export type AlertPrefsInput = z.infer<typeof alertPrefsSchema>;
