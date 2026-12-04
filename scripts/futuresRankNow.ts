/**
 * Snapshot of the expected-return ranking on the latest CLOSED bars (spot-proxy features; the live radar uses live
 * futures quotes). Shows what the Radar's opportunity panel would say now, for a given capital.
 *   npx tsx scripts/futuresRankNow.ts [capital]
 */
import { prisma } from "../src/config/database.js";
import * as repo from "../src/modules/futures/repositories/futuresInstrument.repository.js";
import { aggregateTo4h, barCloseTime, closedBars, toBars, type Timeframe } from "../src/modules/futures/calculations/candles.js";
import { radarConfigSchema } from "../src/modules/futures/configurations/radar.config.js";
import { paperConfigSchema } from "../src/modules/futures/configurations/paper.config.js";
import { backtestConfigSchema } from "../src/modules/futures/configurations/backtest.config.js";
import { PROFILE_TIMEFRAMES, type Profile } from "../src/modules/futures/strategies/types.js";
import type { Bar } from "../src/modules/futures/types/futures.types.js";
import { listContracts } from "../src/modules/futures/services/futuresContracts.service.js";
import { closedCount, spotFeaturesAt } from "../src/modules/futures/strategies/backtest.js";
import { evaluateFutures } from "../src/modules/futures/strategies/engine.js";
import { judgeReplayVerdict, loadReplayVerdicts } from "../src/modules/futures/services/futuresEvidence.service.js";
import { gapProfile } from "../src/modules/futures/calculations/expectancy.js";
import { rankOpportunities } from "../src/modules/futures/calculations/opportunityRank.js";
import { marketTrendOf } from "../src/modules/futures/calculations/regime.js";
import { vixChange5d } from "../src/modules/futures/calculations/contextFilters.js";

const now = Date.now();
const capital = process.argv[2] ? Number(process.argv[2]) : null;
const cfg = radarConfigSchema.parse({}), paper = paperConfigSchema.parse({}), bt = backtestConfigSchema.parse({});
const load = async (id: string, tf: Timeframe, hv: boolean): Promise<Bar[]> => { const key = tf === "4hour" ? "1hour" : tf; const b = closedBars(toBars(await repo.findCandles(id, key, new Date(now - 400 * 86_400_000), new Date(now)), hv), key as Timeframe, now); return tf === "4hour" ? aggregateTo4h(b, now) : b; };
const contracts = (await listContracts(now)).filter((c) => c.contractMonth === "CURRENT" && c.spotInstrumentKey);
const ids = new Map((await repo.findIdsByKeys([...contracts.map((c) => c.spotInstrumentKey!), "NSE_INDEX|India VIX"])).map((r) => [r.instrumentKey, r.id]));
const verdicts = await loadReplayVerdicts(now);
const calendar = (await prisma.marketEvent.findMany({ where: { riskLevel: { in: ["HIGH", "MEDIUM"] }, startDate: { gt: new Date(now), lte: new Date(now + 12 * 86_400_000) } }, select: { name: true, startDate: true, marketsAffected: true } })).map((e) => ({ t: e.startDate.getTime(), name: e.name, markets: e.marketsAffected })).sort((a, b) => a.t - b.t);
const niftyDaily = await load(ids.get(contracts.find((c) => c.underlying === "NIFTY")!.spotInstrumentKey!)!, "day", false);
const vixDaily = ids.get("NSE_INDEX|India VIX") ? await load(ids.get("NSE_INDEX|India VIX")!, "day", false) : [];
const preds = [];
for (const profile of ["SWING", "POSITIONAL"] as Profile[]) {
  const tfs = PROFILE_TIMEFRAMES[profile];
  for (const c of contracts) {
    const id = ids.get(c.spotInstrumentKey!); if (!id) continue;
    const hv = c.segment === "STOCK";
    const bars = { entry: await load(id, tfs.entry, hv), confirmation: await load(id, tfs.confirmation, hv), primary: await load(id, tfs.primary, hv), daily: await load(id, "day", hv) };
    const i = bars.entry.length - 1; if (i < 60) continue;
    const t = barCloseTime(bars.entry[i].time, tfs.entry);
    const f = spotFeaturesAt({ underlying: c.underlying, segment: c.segment, profile, bars, i, c: closedCount(bars.confirmation, bars.confirmation.map((b) => barCloseTime(b.time, tfs.confirmation)), t, 0), p: closedCount(bars.primary, bars.primary.map((b) => barCloseTime(b.time, tfs.primary)), t, 0), d: closedCount(bars.daily, bars.daily.map((b) => barCloseTime(b.time, "day")), t, 0), lotSize: c.lotSize, tickSize: c.tickSize || 0.05, assumedSpreadPercent: bt.assumedSpreadPercent, event: { available: true, blockingEvent: null } });
    if (!f) continue;
    const pr = evaluateFutures(f, cfg, { now: t, tradingDaysToExpiry: null, evidence: (sid, side) => judgeReplayVerdict(verdicts.get(`${profile}:${sid}:${side}`) ?? null, cfg.evidenceGate, now), marketTrend: marketTrendOf(niftyDaily, "NIFTY"), calendar, vixChange5d: vixChange5d(vixDaily), gap: gapProfile(bars.daily) });
    if (pr.referencePrice !== null) preds.push({ instrument: pr.instrument, profile, contract: pr.contract, expiry: pr.expiry, segment: pr.segment, lotSize: pr.lotSize, referencePrice: pr.referencePrice, classStatus: pr.classification.status, classDirection: pr.classification.direction, expectancy: pr.expectancy });
  }
}
const r = rankOpportunities(preds, { cfg, capital, riskPct: cfg.risk.riskPerTradePct, marginPercent: paper.marginPercent, maxMarginUtilisationPct: paper.maximumMarginUtilisationPct, maxLotsPerTrade: paper.maximumLotsPerTrade });
const fmt = (o: (typeof r.monitor)[number] | null) => o ? `${o.side} ${o.instrument} ${o.profile} ${o.strategyId} | won ${o.history?.winRate.toFixed(0)}% of ${o.history?.trades} (worst ${o.history?.winRateLow.toFixed(0)}%) | avg win ₹${o.avgNetWinPerLot} loss ₹${o.avgNetLossPerLot} | expected ₹${o.expectedNetPerLot} (${o.expectedR}R) conservative ₹${o.conservativeNetPerLot} (${o.conservativeR}R) | adverse ${o.expectedAdversePts} pts | gap ₹${o.gapRiskPerLot}${o.gapBeyondStop ? " PAST STOP" : ""} | event ${o.eventInWindow ?? "-"} | lots ${o.affordableLots ?? "n/a"} | margin ₹${o.marginPerLot} | ${o.role}` : "none";
console.log(`Bars up to ${new Date(Math.max(...preds.map(() => now))).toISOString()} - ${preds.length} contract-styles, ${r.considered} sides with a setup, ${r.withHistory} with history`);
console.log("DECISION:", r.decision);
console.log("VALIDATED:", fmt(r.validated));
console.log("RESEARCH :", fmt(r.research));
r.monitor.forEach((o, k) => console.log(`MONITOR ${k + 1}:`, fmt(o)));
await prisma.$disconnect();
