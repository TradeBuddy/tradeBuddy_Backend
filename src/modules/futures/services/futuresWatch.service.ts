import { prisma } from "../../../config/database.js";
import { logger } from "../../../utils/logger.js";
import { BadRequestError, NotFoundError } from "../../../utils/errors.js";
import type { FuturesPrediction } from "../types/radar.types.js";

/**
 * "Alert me" on the Futures Radar (spec §5 of the opportunity proposal): a user watches a contract + trading style; after
 * every radar cycle its status is compared with the last one seen, and a notification is written when it moves UP to
 * Almost ready (WATCH), Research (ready, unproven - paper only) or Ready. Downgrades are remembered silently, so a later
 * re-upgrade notifies again; one notification per watch per COOLDOWN at most, so a flickering status can't spam.
 */

export const MAX_WATCHES = 25;
const COOLDOWN_MS = 30 * 60_000;

/** 0 = nothing to do / early signs, 1 = almost ready, 2 = research (paper only), 3 = ready. */
export function levelOf(p: Pick<FuturesPrediction, "classification">): { level: number; status: string } {
  const c = p.classification;
  if (!c) return { level: 0, status: "NO_TRADE" };
  if (c.status === "READY") return { level: 3, status: "READY" };
  if (c.status === "WATCH" && c.research) return { level: 2, status: "RESEARCH" };
  if (c.status === "WATCH") return { level: 1, status: "WATCH" };
  return { level: 0, status: c.status };
}

const STATUS_TEXT: Record<string, string> = { READY: "Ready to trade", RESEARCH: "Research · paper only", WATCH: "Almost ready", EMERGING: "Early signs", AVOID: "Avoid", NO_TRADE: "No trade", DATA_UNAVAILABLE: "No data" };
const PROFILE_TEXT: Record<string, string> = { INTRADAY: "Intraday", SWING: "Swing", POSITIONAL: "Positional" };

/** Pure: the notification for a move from `from` to `to`, or null when it isn't an upgrade worth telling. */
export function notificationFor(p: FuturesPrediction, from: { level: number | null; status: string | null }, to: { level: number; status: string }) {
  if (to.level < 1 || from.level === null || to.level <= from.level) return null;
  const side = p.classification?.direction && p.classification.direction !== "NEUTRAL" ? ` ${p.classification.direction}` : "";
  const title = `${p.instrument} ${PROFILE_TEXT[p.profile] ?? p.profile}: ${STATUS_TEXT[to.status] ?? to.status}`;
  const message = to.status === "READY"
    ? `${p.instrument}${side} is ready to trade - every check passed and its strategy is validated. Open it to see the full plan.`
    : to.status === "RESEARCH"
      ? `${p.instrument}${side} passed every live check, but its strategy isn't proven in past testing yet - paper trading only.`
      : `${p.instrument}${side} is almost ready${p.readiness?.nextStep ? ` - ${p.readiness.nextStep.replace(/^Waiting for: /, "still needs ").replace(/ \(.*$/, "")}` : ""}.`;
  return { title, message };
}

export async function listWatches(userId: string) {
  return prisma.futuresRadarWatch.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, select: { id: true, instrument: true, profile: true, lastStatus: true, createdAt: true } });
}

export async function addWatch(userId: string, instrument: string, profile: string) {
  const count = await prisma.futuresRadarWatch.count({ where: { userId } });
  const existing = await prisma.futuresRadarWatch.findUnique({ where: { userId_instrument_profile: { userId, instrument, profile } } });
  if (existing) return existing;
  if (count >= MAX_WATCHES) throw new BadRequestError(`You can watch up to ${MAX_WATCHES} contracts - remove one first`);
  return prisma.futuresRadarWatch.create({ data: { userId, instrument, profile } });
}

export async function removeWatch(userId: string, instrument: string, profile: string) {
  const res = await prisma.futuresRadarWatch.deleteMany({ where: { userId, instrument, profile } });
  if (!res.count) throw new NotFoundError("Not watching this contract");
  return { instrument, profile, removed: true };
}

export async function listNotifications(userId: string, limit = 30) {
  const [items, unread] = await Promise.all([
    prisma.futuresRadarNotification.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: limit, select: { id: true, instrument: true, profile: true, fromStatus: true, toStatus: true, title: true, message: true, createdAt: true, readAt: true } }),
    prisma.futuresRadarNotification.count({ where: { userId, readAt: null } }),
  ]);
  return { items, unread };
}

export async function markRead(userId: string, ids?: string[]) {
  const res = await prisma.futuresRadarNotification.updateMany({ where: { userId, readAt: null, ...(ids?.length ? { id: { in: ids } } : {}) }, data: { readAt: new Date() } });
  return { updated: res.count };
}

/** After a radar cycle: compare every watched contract with its last level and notify on upgrades. Never throws. */
export async function checkWatches(predictions: Map<string, FuturesPrediction>, now = Date.now()): Promise<number> {
  try {
    const watches = await prisma.futuresRadarWatch.findMany();
    let raised = 0;
    for (const w of watches) {
      const p = predictions.get(`${w.instrument}:${w.profile}`);
      if (!p) continue;
      const to = levelOf(p);
      if (w.lastLevel === to.level && w.lastStatus === to.status) continue;
      const note = notificationFor(p, { level: w.lastLevel, status: w.lastStatus }, to);
      const coolingDown = w.lastNotifiedAt !== null && now - w.lastNotifiedAt.getTime() < COOLDOWN_MS && to.level < 3;
      if (note && !coolingDown) {
        await prisma.$transaction([
          prisma.futuresRadarNotification.create({ data: { userId: w.userId, watchId: w.id, instrument: w.instrument, profile: w.profile, fromStatus: w.lastStatus, toStatus: to.status, title: note.title, message: note.message } }),
          prisma.futuresRadarWatch.update({ where: { id: w.id }, data: { lastLevel: to.level, lastStatus: to.status, lastNotifiedAt: new Date(now) } }),
        ]);
        raised++;
      } else {
        await prisma.futuresRadarWatch.update({ where: { id: w.id }, data: { lastLevel: to.level, lastStatus: to.status } });
      }
    }
    return raised;
  } catch (error) {
    logger.warn({ error }, "Futures radar watches: check failed - will retry next cycle");
    return 0;
  }
}
