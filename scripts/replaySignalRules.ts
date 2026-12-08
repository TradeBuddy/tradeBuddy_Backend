/**
 * Old vs new signal-quality rules over past "What to buy now" signals (E3).
 *
 *   npx tsx scripts/replaySignalRules.ts
 *   npx tsx scripts/replaySignalRules.ts --model=storage/options-research/autotrade_rules_results.json --out=storage/signal-rules-replay.json
 *
 * Two sources, never mixed:
 *  - REAL QUOTES: the Radar's own signal log (OptionsRadarSignal, closed signals) - real option prices, 1 lot after
 *    charges. Split by date into an earlier 70% and a later 30% ("holdout").
 *  - MODEL PRICES: the research replay's trades (Black-Scholes option prices at India VIX), split as the research was:
 *    discovery (to 30 Jun 2026) and holdout (from 1 Jul 2026).
 * The new rules use only what was known when each signal was shown (no look-ahead) and the configured thresholds -
 * nothing is tuned here. Read-only: nothing is written to the database.
 */
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { disconnectDatabase, prisma } from "../src/config/database.js";
import { env } from "../src/config/env.js";
import { applyNewRules, replayStats, type ReplayCandidate } from "../src/services/signalRulesReplay.js";

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const MODEL_FILE = arg("model") ?? "storage/options-research/autotrade_rules_results.json";
const EVENTS_FILE = "storage/options-research/high_events.json";
const hm = (s: string) => { const [h, m] = s.split(":").map(Number); return h * 60 + m; };
const istMinutes = (d: Date) => { const t = new Date(d.getTime() + 19_800_000); return t.getUTCHours() * 60 + t.getUTCMinutes(); };

/** India HIGH-impact events inside the session (09:15-15:30 IST), by date - known in advance. */
function sessionEvents(rows: Array<{ name: string; date: string; minutes: number }>): Map<string, { name: string; at: string }> {
  const out = new Map<string, { name: string; at: string }>();
  for (const e of rows) {
    if (!e.name.startsWith("India") || e.minutes < 9 * 60 + 15 || e.minutes > 15 * 60 + 30 || out.has(e.date)) continue;
    out.set(e.date, { name: e.name.replace(/^India:\s*/, ""), at: `${String(Math.floor(e.minutes / 60)).padStart(2, "0")}:${String(e.minutes % 60).padStart(2, "0")}` });
  }
  return out;
}

async function realQuoteCandidates(): Promise<ReplayCandidate[]> {
  const rows = await prisma.optionsRadarSignal.findMany({ where: { status: "CLOSED", netPnl: { not: null } }, orderBy: { shownAt: "asc" } });
  if (!rows.length) return [];
  const events = await prisma.marketEvent.findMany({ where: { riskLevel: "HIGH", name: { startsWith: "India" } }, select: { name: true, startDate: true } });
  const ev = sessionEvents(events.map((e) => ({ name: e.name, date: new Date(e.startDate.getTime() + 19_800_000).toISOString().slice(0, 10), minutes: istMinutes(e.startDate) })));
  const dates = [...new Set(rows.map((r) => r.tradeDate))].sort();
  const cut = dates[Math.floor(dates.length * 0.7)] ?? dates[0];
  return rows.map((r) => {
    const minutes = istMinutes(r.shownAt);
    const slot = r.signalKey.split("|")[3];
    const buyUntil = r.experiment === "GAP_FADE" ? 9 * 60 + 45 : r.experiment === "MIDDAY_MOMENTUM" && slot ? hm(slot) + 20 : minutes + 5;
    return {
      id: r.id, symbol: r.symbol, experiment: r.experiment as ReplayCandidate["experiment"], optionType: r.optionType as "CE" | "PE", date: r.tradeDate, minutes, buyUntil,
      exitMinutes: r.exitAt ? istMinutes(r.exitAt) : undefined,
      net: r.netPnl as number, rewardRisk: r.rewardRisk, bid: r.bidAtEntry ?? null, ask: r.askAtEntry ?? null, eventDay: ev.get(r.tradeDate) ?? null,
      // A3: null column = logged before the reading was kept (not replayable); "NONE" = no fresh reading then.
      prediction: r.predictionDirection === null ? undefined : r.predictionDirection === "NONE" ? null : r.predictionDirection,
      period: r.tradeDate >= cut ? "holdout (last 30% of days)" : "earlier (first 70% of days)",
    };
  });
}

let modelExcludedByOld = 0;

function modelCandidates(): ReplayCandidate[] {
  if (!existsSync(MODEL_FILE)) return [];
  const data = JSON.parse(readFileSync(MODEL_FILE, "utf8")) as { trades: Array<Record<string, unknown>> };
  const evRows = existsSync(EVENTS_FILE) ? (JSON.parse(readFileSync(EVENTS_FILE, "utf8")) as Array<{ name: string; ist: string }>) : [];
  // The research file's `ist` is IST wall-clock time written with a Z suffix.
  const ev = sessionEvents(evRows.map((e) => ({ name: e.name, date: e.ist.slice(0, 10), minutes: hm(e.ist.slice(11, 16)) })));
  // OLD = what the live rules already showed: the indicator call's one-losing-try rule (F7) was live before this
  // change, so those trades are not in the OLD baseline either. (The momentum prediction guard was live under both
  // rule sets but the prediction is not in this data, so neither side applies it.)
  const shownByOld = data.trades.filter((t) => !(t.signal === "INDICATOR" && t.side === "CE" && t.F7_one_losing_try === false));
  modelExcludedByOld = data.trades.length - shownByOld.length;
  return shownByOld.map((t, i) => {
    const minutes = hm(String(t.entry_time));
    const experiment = t.signal as ReplayCandidate["experiment"];
    return {
      id: `model-${i}`, symbol: String(t.symbol), experiment, optionType: t.side as "CE" | "PE", date: String(t.date), minutes,
      buyUntil: experiment === "GAP_FADE" ? Math.max(minutes + 1, 9 * 60 + 45) : experiment === "MIDDAY_MOMENTUM" ? minutes + 15 : minutes + 5,
      net: Number(t.net), rewardRisk: typeof t.rr === "number" ? t.rr : null, bid: null, ask: null, eventDay: ev.get(String(t.date)) ?? null, period: String(t.period),
    };
  });
}

type Row = { source: string; period: string; rules: string } & ReturnType<typeof replayStats>;

/** Each new rule on its own (the others off) - which rule moves the result. Only rules this data can replay. */
const SINGLE_RULES = [
  ["A1 gap fade calls only", "gapFadeCallsOnly"], ["A2 momentum calls only when STRONG", "momentumCallsStrongOnly"],
  ["A4 no gap fade on event days", "gapFadeBlockOnEventDays"], ["A5 one signal only", "oneSignalOnly"],
] as const;
const RULE_FLAGS = ["gapFadeCallsOnly", "momentumCallsStrongOnly", "indicatorRequiresPrediction", "gapFadeBlockOnEventDays", "oneSignalOnly", "spreadGate"] as const;

function perRule(source: string, candidates: ReplayCandidate[]): Row[] {
  const periods = [...new Set(candidates.map((c) => c.period))].sort();
  const off = Object.fromEntries(RULE_FLAGS.map((f) => [f, false]));
  const rows: Row[] = [];
  const variants: Array<[string, Partial<Record<(typeof RULE_FLAGS)[number], boolean>>]> = [
    ...SINGLE_RULES.map(([label, flag]) => [`only ${label}`, { [flag]: true }] as [string, Partial<Record<(typeof RULE_FLAGS)[number], boolean>>]),
    ["all new rules except A5", Object.fromEntries(RULE_FLAGS.filter((f) => f !== "oneSignalOnly").map((f) => [f, true]))],
  ];
  for (const [label, on] of variants) {
    const kept = new Set(applyNewRules(candidates, { ...env.signalQuality, ...off, ...on }).kept.map((c) => c.id));
    for (const period of periods) rows.push({ source, period, rules: label, ...replayStats(candidates.filter((c) => c.period === period && kept.has(c.id))) });
  }
  return rows;
}

function compare(source: string, candidates: ReplayCandidate[]): { rows: Row[]; perRule: Row[]; hiddenByReason: Record<string, { count: number; net: number }>; notReplayed: string[] } {
  const decision = applyNewRules(candidates, env.signalQuality);
  const keptIds = new Set(decision.kept.map((c) => c.id));
  const periods = [...new Set(candidates.map((c) => c.period))].sort();
  const rows: Row[] = [];
  for (const period of [...periods, "ALL"]) {
    const inP = (c: ReplayCandidate) => period === "ALL" || c.period === period;
    rows.push({ source, period, rules: "OLD", ...replayStats(candidates.filter(inP)) });
    rows.push({ source, period, rules: "NEW", ...replayStats(candidates.filter((c) => inP(c) && keptIds.has(c.id))) });
  }
  const hiddenByReason: Record<string, { count: number; net: number }> = {};
  for (const h of decision.hidden) {
    const r = (hiddenByReason[h.code] ??= { count: 0, net: 0 });
    r.count += 1;
    r.net += Math.round(h.c.net);
  }
  return { rows, perRule: perRule(source, candidates), hiddenByReason, notReplayed: decision.notReplayed };
}

function print(title: string, out: ReturnType<typeof compare>) {
  console.log(`\n${title}`);
  const fmt = (v: number | null) => (v === null ? "-" : String(v));
  const head = (w: number) => console.log(["Period".padEnd(30), "Rules".padEnd(w), "Trades", "Win %", "PF", "Net Rs", "Max DD Rs"].join(" | "));
  const line = (r: Row, w: number) => console.log([r.period.padEnd(30), r.rules.padEnd(w), String(r.trades).padStart(6), fmt(r.winPct).padStart(5), fmt(r.profitFactor).padStart(4), String(r.net).padStart(8), String(r.maxDrawdown).padStart(9)].join(" | "));
  head(5);
  for (const r of out.rows) line(r, 5);
  console.log("\nEach rule on its own (vs OLD above):");
  head(40);
  for (const r of out.perRule) line(r, 40);
  console.log("Hidden by the new rules:", Object.entries(out.hiddenByReason).map(([k, v]) => `${k} ${v.count} (net of hidden ${v.net})`).join("; ") || "none");
  if (out.notReplayed.length) console.log("Not replayed (data missing):", out.notReplayed.join("; "));
}

async function main() {
  const real = await realQuoteCandidates();
  const model = modelCandidates();
  const result: Record<string, unknown> = { generatedAt: new Date().toISOString(), config: env.signalQuality };
  if (real.length) { const r = compare("REAL QUOTES (signal log)", real); print(`REAL QUOTES - Radar signal log, ${real.length} closed signals`, r); result.realQuotes = r; }
  else { console.log("\nREAL QUOTES - the signal log has no closed signals in this database: INSUFFICIENT_DATA"); result.realQuotes = "INSUFFICIENT_DATA"; }
  if (model.length) {
    const m = compare("MODEL PRICES (research)", model);
    print(`MODEL PRICES - research replay (${MODEL_FILE}), ${model.length} trades the old rules showed (${modelExcludedByOld} indicator calls the old one-losing-try rule already blocked are left out); Black-Scholes option prices, NOT real quotes`, m);
    console.log("Note: A1 / A2 were chosen with the full year of these model results in view, so the holdout here is not an independent test of them.");
    result.modelPrices = m;
  } else { console.log(`\nMODEL PRICES - ${MODEL_FILE} not found`); result.modelPrices = "NOT_FOUND"; }
  const out = arg("out");
  if (out) { writeFileSync(out, JSON.stringify(result, null, 2)); console.log(`\nSaved ${out}`); }
}

main().catch((err) => { console.error(err); process.exitCode = 1; }).finally(() => disconnectDatabase());
