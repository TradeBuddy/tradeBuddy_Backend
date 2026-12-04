/** V6 research: exports Upstox futures DAILY candles of the listed contracts (for overnight-gap and MTM measurement). */
import { mkdirSync, writeFileSync } from "node:fs";
import { prisma } from "../src/config/database.js";
const rows = await prisma.$queryRawUnsafe<Array<{ s: string; d: string; o: number; h: number; l: number; c: number }>>(`
  select i.symbol s, to_char(c.timestamp + interval '330 minutes','YYYY-MM-DD') d, c.open::float o, c.high::float h, c.low::float l, c.close::float c
  from "Candle" c join "Instrument" i on i.id = c."instrumentId" where i."instrumentType"::text = 'FUTURE' and c.interval = 'day' order by 1, 2`);
const out: Record<string, Array<[string, number, number, number, number]>> = {};
for (const r of rows) (out[r.s] ??= []).push([r.d, r.o, r.h, r.l, r.c]);
mkdirSync("storage/futures-v6", { recursive: true });
writeFileSync("storage/futures-v6/futures_daily.json", JSON.stringify(out));
console.log(`${Object.keys(out).length} contracts, ${rows.length} daily candles`);
await prisma.$disconnect();
