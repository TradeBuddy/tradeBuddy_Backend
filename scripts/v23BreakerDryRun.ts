/**
 * V2.3 AP-01 / AP-07 dry run (READ-ONLY): what the circuit breakers would decide now for each auto-pilot experiment,
 * from the real closed trades in the database. Writes storage/v23/breaker-dry-run.json. Records nothing.
 *   npx tsx --env-file=.env scripts/v23BreakerDryRun.ts
 */
import { writeFileSync } from "node:fs";
import { prisma } from "../src/config/database.js";
import { env } from "../src/config/env.js";
import { evaluateCircuitBreakers, entryDecision, maxDrawdown, trailingLosses } from "../src/services/circuitBreaker.js";
import { AUTOPILOT_STRATEGY_VERSIONS, breakerLimits, loadPassBreakers, strategyKeyOf } from "../src/services/strategySuspension.service.js";

const now = Date.now();
const pass = await loadPassBreakers(now);
const trips = evaluateCircuitBreakers({ now, accountKey: "-", capital: null, fallbackCapital: env.risk.paperFund, accountTrades: [], openNet: 0, strategyTrades: pass.strategyTrades, strategyReferenceCapital: env.risk.paperFund, limits: breakerLimits() });
const out = Object.keys(AUTOPILOT_STRATEGY_VERSIONS).map((source) => {
  const key = strategyKeyOf(source);
  const ts = pass.strategyTrades[key] ?? [];
  const d = entryDecision(trips, pass.lifecycles.get(key)?.state ?? null, { accountKey: "-", strategyKey: key, symbol: "NIFTY" });
  return { strategy: key, signals: ts.length, net: Math.round(ts.reduce((s, t) => s + t.netPnl, 0)), trailingLosses: trailingLosses(ts), maxDrawdown: Math.round(maxDrawdown(ts)), storedLifecycle: pass.lifecycles.get(key)?.state ?? "ACTIVE (no record)", wouldAllowEntries: d.allowed, effectiveState: d.state, reasons: d.reasons };
});
// Replay of the recorded production experiment trades (storage/momentum-v2/results.json, copied from the production
// database during the DOC-07 reconciliation): what the breakers would have done, trade by trade.
import { readFileSync } from "node:fs";
import { signalOutcomes } from "../src/services/circuitBreaker.js";
const prod = (JSON.parse(readFileSync("storage/momentum-v2/results.json", "utf8")).production.rows as Array<{ source: string; sym: string; enteredAt: string; closedAt: string; net: number; entryIst: string }>).sort((a, b) => a.closedAt.localeCompare(b.closedAt));
const replay: unknown[] = [];
for (const source of [...new Set(prod.map((r) => r.source))]) {
  const rows = prod.filter((r) => r.source === source);
  let firstBlock: unknown = null;
  for (let i = 0; i < rows.length; i++) {
    const at = Date.parse(rows[i].closedAt);
    const ts = signalOutcomes(rows.slice(0, i + 1).map((r) => ({ strategy: source, symbol: r.sym, closedAt: Date.parse(r.closedAt), netPnl: r.net, openedAt: Date.parse(r.enteredAt) })));
    const tr = evaluateCircuitBreakers({ now: at, accountKey: "-", capital: null, fallbackCapital: env.risk.paperFund, accountTrades: [], openNet: 0, strategyTrades: { [source]: ts }, strategyReferenceCapital: env.risk.paperFund, limits: breakerLimits() });
    const d = entryDecision(tr, null, { accountKey: "-", strategyKey: source, symbol: rows[i].sym });
    if (!firstBlock && (!d.allowed || d.state !== "ACTIVE")) firstBlock = { afterTrade: rows[i].entryIst, state: d.state, allowed: d.allowed, reasons: d.reasons, tradesAfter: rows.length - i - 1, netAfter: Math.round(rows.slice(i + 1).reduce((s, r) => s + r.net, 0)) };
  }
  replay.push({ source, trades: rows.length, net: Math.round(rows.reduce((s, r) => s + r.net, 0)), firstDegradeOrSuspend: firstBlock });
}
console.log(JSON.stringify(replay, null, 1));

const result = { generatedAt: new Date(now).toISOString(), mode: env.autoPilot.circuitBreakers, referenceCapital: env.risk.paperFund, limits: breakerLimits(), note: "Dry run on the local database - nothing was recorded. One outcome per signal (median across accounts).", strategies: out, productionReplay: replay };
writeFileSync("storage/v23/breaker-dry-run.json", JSON.stringify(result, null, 2));
console.log(JSON.stringify(out, null, 1));
await prisma.$disconnect();
