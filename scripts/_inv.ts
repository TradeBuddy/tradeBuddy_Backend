import { prisma } from "../src/config/database.js";
import * as repo from "../src/modules/futures/repositories/futuresInstrument.repository.js";
import { aggregateTo4h, closedBars, toBars, barCloseTime } from "../src/modules/futures/calculations/candles.js";
import { radarConfigSchema } from "../src/modules/futures/configurations/radar.config.js";
import { listContracts } from "../src/modules/futures/services/futuresContracts.service.js";
import { spotFeaturesAt, closedCount } from "../src/modules/futures/strategies/backtest.js";
import { evaluateFutures } from "../src/modules/futures/strategies/engine.js";
import { PROFILE_TIMEFRAMES } from "../src/modules/futures/strategies/types.js";
const cfg = radarConfigSchema.parse({});
const now = Date.now();
const contracts = (await listContracts(now)).filter((c) => c.contractMonth === "CURRENT" && ["BHARTIARTL", "BEL", "RELIANCE"].includes(c.underlying));
const ids = new Map((await repo.findIdsByKeys(contracts.map((c) => c.spotInstrumentKey!))).map((r) => [r.instrumentKey, r.id]));
for (const c of contracts) for (const profile of ["SWING", "INTRADAY"] as const) {
  const id = ids.get(c.spotInstrumentKey!)!; const hv = c.segment === "STOCK";
  const load = async (tf: string) => { const k = tf === "4hour" ? "1hour" : tf; const b = closedBars(toBars(await repo.findCandles(id, k, new Date(now - 1900 * 86400000), new Date(now)), hv), k as any, now); return tf === "4hour" ? aggregateTo4h(b, now) : b; };
  const tfs = PROFILE_TIMEFRAMES[profile];
  const bars = { entry: await load(tfs.entry), confirmation: await load(tfs.confirmation), primary: await load(tfs.primary), daily: await load("day") };
  const i = bars.entry.length - 1; const t = barCloseTime(bars.entry[i].time, tfs.entry as any);
  const cc = closedCount(bars.confirmation, bars.confirmation.map((b) => barCloseTime(b.time, tfs.confirmation as any)), t, 0);
  const pp = closedCount(bars.primary, bars.primary.map((b) => barCloseTime(b.time, tfs.primary as any)), t, 0);
  const dd = closedCount(bars.daily, bars.daily.map((b) => barCloseTime(b.time, "day")), t, 0);
  const f = spotFeaturesAt({ underlying: c.underlying, segment: c.segment, profile, bars, i, c: cc, p: pp, d: dd, lotSize: c.lotSize, tickSize: c.tickSize || 0.05, assumedSpreadPercent: 0.05, event: { available: true, blockingEvent: null } })!;
  const p = evaluateFutures(f, cfg, { now: t, tradingDaysToExpiry: null });
  console.log(`\n== ${c.underlying} ${profile} @ ${new Date(t).toISOString()}  BUY ${p.technicalScore.buy} SELL ${p.technicalScore.sell} raw ${p.scores.buy.total.toFixed(1)}/${p.scores.sell.total.toFixed(1)} lean ${p.marketView.lean} dir ${p.classification.direction} status ${p.classification.status} codes ${p.classification.reasonCodes.join(",")}`);
  console.log("   regime", f.directionalRegime, f.volatilityRegime, "ADX entry/conf/prim", f.trend.entry.adx?.toFixed(1), f.trend.confirmation.adx?.toFixed(1), f.trend.primary.adx?.toFixed(1), "trend dirs", f.trend.entry.direction, f.trend.confirmation.direction, f.trend.primary.direction);
  for (const s of p.strategies) console.log("   ", s.id, s.side, s.eligible ? "ELIGIBLE" : "-", s.conditions.filter((x) => x.required && x.passed !== true).map((x) => `${x.name} [${x.detail}]`).join("; ").slice(0, 220));
  console.log("   readiness", p.readiness?.passed, "/", p.readiness?.total, "strategy shown", p.readiness?.strategyId);
}
await prisma.$disconnect();
