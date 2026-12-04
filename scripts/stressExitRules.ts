/**
 * Exit-rule stress report: the named market scenarios and seeded random markets, replayed through the live
 * monitor (see tests/qa/profitProtection.test.ts for the guarantees asserted on every path). Prints Markdown.
 *
 *   npm run stress:exits -- [--paths=200] [--out=docs/stress.md]
 *
 * Synthetic markets carry no edge: the option prices follow the simulated underlying fairly, so the average
 * result shows what the exit rules and costs do - not what the engine's entries would earn.
 */
import { writeFileSync } from "node:fs";
import { replayTrade } from "../src/services/exitReplay.js";
import { alertPrefsFor, type AlertPrefs } from "../src/services/lockedTradeRules.js";
import type { StrategyType } from "../src/models/strategy.model.js";
import { auditReplay, chargesFor, DEFINED_RISK, randomPath, randomSource, SCENARIOS, scenarioPath, simulateTrade, STRATEGY_LEGS, type ReplayAudit } from "../tests/qa/support/marketSim.js";

const args = new Map(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=") as [string, string]));
const PATHS = Number(args.get("paths") ?? 200);
const STRATEGIES = Object.keys(STRATEGY_LEGS) as StrategyType[];
const BASE = alertPrefsFor("MODERATE");
const REGIMES = {
  normal: (r: ReturnType<typeof randomSource>) => ({ vol: 0.1 + 0.08 * r.uniform(), drift: 0.4 * r.normal(), iv0: 0.11 + 0.06 * r.uniform(), jumpChance: 0.03 }),
  stress: (r: ReturnType<typeof randomSource>) => ({ vol: 0.15 + 0.2 * r.uniform(), drift: (r.uniform() - 0.5) * 3, iv0: 0.13 + 0.12 * r.uniform(), jumpChance: 0.12 }),
};
const SETTINGS: Array<{ name: string; prefs: Partial<AlertPrefs> }> = [
  { name: "Moderate (default)", prefs: {} },
  { name: "Let winners run (give-back 50%, trail 40%)", prefs: { giveBackPercent: 50, trailPercentDebit: 40, trailPercentCredit: 35 } },
  { name: "Tighter (give-back 25%, trail 20%)", prefs: { giveBackPercent: 25, trailPercentDebit: 20, trailPercentCredit: 20 } },
];

type Row = { a: ReplayAudit; missedStop: boolean };
function run(strategy: StrategyType, path: ReturnType<typeof randomPath>, prefs: AlertPrefs, id: string): Row | null {
  const sim = simulateTrade(strategy, path, 2, id);
  if (!sim) return null;
  const result = replayTrade(sim.candidate, sim.series, { policy: "RULEBOOK", prefs, slippage: 0.5, charges: chargesFor });
  return result ? { a: auditReplay(sim, result), missedStop: result.stopCrossed && !result.stopAlerted } : null;
}
function randomRows(strategy: StrategyType, regime: keyof typeof REGIMES, prefs: AlertPrefs): Row[] {
  const rows: Row[] = [];
  for (let i = 0; i < PATHS; i++) {
    const options = REGIMES[regime](randomSource((regime === "normal" ? 1_000 : 2_000) + i));
    const row = run(strategy, randomPath((regime === "normal" ? 5_000 : 6_000) + i, options), prefs, `${strategy}#${i}`);
    if (row) rows.push(row);
  }
  return rows;
}

const inr = (x: number) => `${x < 0 ? "−" : ""}₹${Math.abs(Math.round(x)).toLocaleString("en-IN")}`;
const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : "—");
const avg = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / Math.max(1, xs.length);
const label = (s: string) => s.split("_").map((w) => w[0] + w.slice(1).toLowerCase()).join(" ");

const out: string[] = [];
const started = Date.now();

out.push(`## Named scenarios (2 lots; result with the rules / held to expiry)`, "");
out.push(`| Scenario | ${STRATEGIES.map(label).join(" | ")} |`, `|---|${STRATEGIES.map(() => "---").join("|")}|`);
for (const [name, scenario] of Object.entries(SCENARIOS)) {
  const cells = STRATEGIES.map((strategy) => {
    const row = run(strategy, scenarioPath(name), BASE, `${strategy}/${name}`)!;
    const better = row.a.net > row.a.hold;
    return `${better ? "**" : ""}${inr(row.a.net)}${better ? "**" : ""} / ${inr(row.a.hold)}`;
  });
  out.push(`| ${scenario.title} | ${cells.join(" | ")} |`);
}
out.push("", "Bold = the rules did better than holding.", "");

for (const regime of Object.keys(REGIMES) as Array<keyof typeof REGIMES>) {
  out.push(`## Random ${regime} markets (${PATHS} paths per strategy, 2 lots)`, "");
  out.push("| Strategy | Win rate: rules / hold | Average: rules / hold | Worst: rules / hold | Missed stops | Reached Target 1 then lost | Worst after being in profit (share of stop) | Worst intraday overshoot past the stop | Gap through the stop |");
  out.push("|---|---|---|---|---|---|---|---|---|");
  for (const strategy of STRATEGIES) {
    const rows = randomRows(strategy, regime, BASE);
    const nets = rows.map((r) => r.a.net);
    const holds = rows.map((r) => r.a.hold);
    const t1 = rows.filter((r) => r.a.reachedT1 && !r.a.breakevenGapped);
    const armed = rows.filter((r) => r.a.armed && !r.a.breakevenGapped);
    const intra = rows.filter((r) => r.a.stopCrossed && !r.a.stopGapped);
    const gapped = rows.filter((r) => r.a.stopGapped);
    const armedWorst = armed.length ? Math.min(...armed.map((r) => r.a.net / Math.abs(r.a.stopTotal))) : null;
    out.push(
      `| ${label(strategy)}${DEFINED_RISK.has(strategy) ? "" : " (uncapped)"} | ${pct(nets.filter((x) => x > 0).length, rows.length)} / ${pct(holds.filter((x) => x > 0).length, rows.length)} | ${inr(avg(nets))} / ${inr(avg(holds))} | ${inr(Math.min(...nets))} / ${inr(Math.min(...holds))} | ${rows.filter((r) => r.missedStop).length} | ${t1.filter((r) => r.a.net <= 0).length} of ${t1.length} | ${armedWorst === null ? "—" : armedWorst >= 0 ? "no loss" : `${Math.round(-armedWorst * 100)}% of the stop`} | ${intra.length ? `${Math.round(Math.max(...intra.map((r) => r.a.beyondStop)) * 100)}%` : "—"} | ${gapped.length ? `${gapped.length} (worst ${Math.round(Math.max(...gapped.map((r) => r.a.beyondStop)) * 100)}% past)` : "0"} |`
    );
  }
  out.push("");
}

out.push(`## Protection settings compared (random normal markets, ${PATHS} paths per strategy, all strategies together)`, "");
out.push("| Setting | Win rate | Average per trade | Worst trade | In profit, then closed at a loss |", "|---|---|---|---|---|");
for (const setting of SETTINGS) {
  const prefs = { ...BASE, ...setting.prefs };
  const rows = STRATEGIES.flatMap((strategy) => randomRows(strategy, "normal", prefs));
  const nets = rows.map((r) => r.a.net);
  const armed = rows.filter((r) => r.a.armed);
  out.push(`| ${setting.name} | ${pct(nets.filter((x) => x > 0).length, rows.length)} | ${inr(avg(nets))} | ${inr(Math.min(...nets))} | ${armed.filter((r) => r.a.net < 0).length} of ${armed.length} |`);
}
out.push("", `_Generated ${new Date().toISOString().slice(0, 10)} in ${Math.round((Date.now() - started) / 1000)} s._`);

const text = out.join("\n");
if (args.get("out")) writeFileSync(args.get("out")!, text + "\n");
console.log(text);
