/** Options auto-trade research export (read-only): 15-minute + daily index bars, India VIX daily and the auto-pilot
 *  indicator score (indicatorRead over the last 120 15-minute bars) at every 15-minute bar close. */
import { writeFileSync } from "node:fs";
import { prisma } from "../src/config/database.js";
import { indicatorRead } from "../src/services/indicatorRead.js";
const KEYS: Record<string, string> = { NIFTY: "NSE_INDEX|Nifty 50", SENSEX: "BSE_INDEX|SENSEX", VIX: "NSE_INDEX|India VIX" };
const out: Record<string, unknown> = {};
for (const [name, key] of Object.entries(KEYS)) {
  const ins = await prisma.instrument.findFirst({ where: { instrumentKey: key }, select: { id: true } });
  if (!ins) { console.log("missing", name); continue; }
  const get = async (interval: string) => (await prisma.candle.findMany({ where: { instrumentId: ins.id, interval }, orderBy: { timestamp: "asc" }, select: { timestamp: true, open: true, high: true, low: true, close: true } }))
    .map((c) => [c.timestamp.getTime(), Number(c.open), Number(c.high), Number(c.low), Number(c.close)] as [number, number, number, number, number]);
  const day = await get("day");
  if (name === "VIX") { out.VIX = day; continue; }
  const m15 = await get("15minute");
  const scores: Array<number | null> = m15.map((_, i) => (i < 60 ? null : indicatorRead(m15.slice(Math.max(0, i - 119), i + 1).map((b) => ({ high: b[2], low: b[3], close: b[4] })))?.score ?? null));
  out[name] = { day, m15, scores };
  console.log(name, "15m bars", m15.length, "daily", day.length, "scores", scores.filter((s) => s !== null).length);
}
writeFileSync("storage/options-research/index_data.json", JSON.stringify(out));
await prisma.$disconnect();
