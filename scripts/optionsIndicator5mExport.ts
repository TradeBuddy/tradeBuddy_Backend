/** Options research export (read-only): NIFTY / SENSEX 5-minute bars built from stored 1-minute candles, and the live
 *  INDICATOR-mode score (indicatorRead over the last 120 5-minute bars, as intradayIndicatorRead) at every 5-minute close. */
import { writeFileSync } from "node:fs";
import { prisma } from "../src/config/database.js";
import { indicatorRead } from "../src/services/indicatorRead.js";
const KEYS: Record<string, string> = { NIFTY: "NSE_INDEX|Nifty 50", SENSEX: "BSE_INDEX|SENSEX" };
const out: Record<string, unknown> = {};
for (const [name, key] of Object.entries(KEYS)) {
  const ins = await prisma.instrument.findFirst({ where: { instrumentKey: key }, select: { id: true } });
  if (!ins) { console.log("missing", name); continue; }
  const m1 = await prisma.candle.findMany({ where: { instrumentId: ins.id, interval: "1minute" }, orderBy: { timestamp: "asc" }, select: { timestamp: true, open: true, high: true, low: true, close: true } });
  const m5: Array<[number, number, number, number, number]> = [];
  for (const c of m1) {
    const t = c.timestamp.getTime(), b = t - (t % 300_000);
    const last = m5[m5.length - 1];
    if (last && last[0] === b) { last[2] = Math.max(last[2], Number(c.high)); last[3] = Math.min(last[3], Number(c.low)); last[4] = Number(c.close); }
    else m5.push([b, Number(c.open), Number(c.high), Number(c.low), Number(c.close)]);
  }
  const scores = m5.map((_, i) => (i < 119 ? null : indicatorRead(m5.slice(i - 119, i + 1).map((x) => ({ high: x[2], low: x[3], close: x[4] })))?.score ?? null));
  out[name] = { m5, scores };
  console.log(name, "5m bars", m5.length, "scores", scores.filter((s) => s !== null).length);
}
writeFileSync("storage/options-research/index_5m.json", JSON.stringify(out));
await prisma.$disconnect();
