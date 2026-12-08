/**
 * Signal-quality backtest study (read-only): which signal types and rule settings make the most net profit.
 *
 *   npx tsx scripts/signalBacktestStudy.ts [--out=storage/reports/signal-backtest-study.md]
 *
 * Sources, never mixed in one number:
 *  - REAL-QUOTE SIGNAL LOG (OptionsRadarSignal): closed signals in this database. Fewer than 30 = INSUFFICIENT_DATA.
 *  - MODEL PRICES: the research replay's trades (Black-Scholes at India VIX on 15-minute index bars), discovery to
 *    30 Jun 2026, holdout from 1 Jul 2026. The trades the OLD rules showed (the indicator call's one-losing-try rule
 *    was already live).
 *  - REAL NIFTY OPTION QUOTES: the minute snapshot archive for the days it covers, mapped to contracts through the
 *    NSE F&O bhavcopy - a check of model prices against real bid / ask on the same trades.
 *  - FUTURES: the latest futures replay run's executed trades (real futures candles).
 * No look-ahead: the rules see only what was known at signal time; exit rules walk bars after the entry only.
 * Thresholds are chosen on the discovery period only; the holdout is reported once.
 */
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createGunzip } from "node:zlib";
import { createInterface } from "node:readline";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { disconnectDatabase, prisma } from "../src/config/database.js";
import { env } from "../src/config/env.js";
import { blackScholes } from "../src/utils/blackScholes.js";
import {
  applyNewRules, costedNet, replayStats, simulateExit, strategyOf,
  type ChargeRates, type ExitRule, type OptionBar, type ReplayCandidate, type ReplayStats,
} from "../src/services/signalRulesReplay.js";

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const OUT = arg("out") ?? "storage/reports/signal-backtest-study-2026-12-07.md";
const RESEARCH = "storage/options-research";
const hm = (s: string) => { const [h, m] = s.split(":").map(Number); return h * 60 + m; };
const CLOSE = 15 * 60 + 30;
const rates: ChargeRates = { ...env.charges };
const ratesStt015: ChargeRates = { ...rates, sttSellPercent: 0.15 };
const SLIP = 1; // % of premium each side where no bid / ask exists
const md: string[] = [];
const out = (s = "") => { md.push(s); console.log(s); };
const rs = (n: number | null) => (n === null ? "-" : Math.round(n).toLocaleString("en-IN"));

type Raw = Record<string, any>;
interface Trade extends ReplayCandidate { raw: Raw; costed: number; costedStt015: number; gross: number; slippage: number; chargesFull: number }

// ---------- load model trades (what the OLD rules showed) ----------
const model = JSON.parse(readFileSync(`${RESEARCH}/autotrade_rules_results.json`, "utf8")) as { trades: Raw[] };
const evRows = JSON.parse(readFileSync(`${RESEARCH}/high_events.json`, "utf8")) as Array<{ name: string; ist: string }>;
const eventByDate = new Map<string, { name: string; at: string }>();
for (const e of evRows) {
  const m = hm(e.ist.slice(11, 16)); // IST wall clock written with a Z suffix
  if (e.name.startsWith("India") && m >= 555 && m <= CLOSE && !eventByDate.has(e.ist.slice(0, 10))) eventByDate.set(e.ist.slice(0, 10), { name: e.name, at: e.ist.slice(11, 16) });
}
const shownByOld = model.trades.filter((t) => !(t.signal === "INDICATOR" && t.side === "CE" && t.F7_one_losing_try === false));
const lotOf = new Map<string, number>();
for (const t of model.trades) if (Math.abs(t.exit_prem - t.entry_prem) > 0.5) lotOf.set(`${t.symbol}|${t.date.slice(0, 7)}`, Math.round(t.gross / (t.exit_prem - t.entry_prem)));
const qtyOf = (t: Raw) => (Math.abs(t.exit_prem - t.entry_prem) > 0.5 ? Math.round(t.gross / (t.exit_prem - t.entry_prem)) : lotOf.get(`${t.symbol}|${t.date.slice(0, 7)}`) ?? (t.symbol === "NIFTY" ? 65 : 20));

function toTrade(t: Raw, i: number, net = Number(t.net), exitPrem = Number(t.exit_prem)): Trade {
  const minutes = hm(t.entry_time), qty = qtyOf(t);
  const c = costedNet({ entry: t.entry_prem, exit: exitPrem, qty }, rates, SLIP);
  return {
    id: `m${i}`, symbol: t.symbol, experiment: t.signal, optionType: t.side, date: t.date, minutes,
    buyUntil: t.signal === "GAP_FADE" ? Math.max(minutes + 1, 585) : t.signal === "MIDDAY_MOMENTUM" ? minutes + 15 : minutes + 5,
    exitMinutes: hm(t.exit_time) + (String(t.reason).startsWith("TIME") ? 0 : 15),
    net, rewardRisk: typeof t.rr === "number" ? t.rr : null, bid: null, ask: null, eventDay: eventByDate.get(t.date) ?? null, period: t.period,
    entryPremium: t.entry_prem, exitPremium: exitPrem, qty, raw: t,
    costed: c.net, costedStt015: costedNet({ entry: t.entry_prem, exit: exitPrem, qty }, ratesStt015, SLIP).net,
    gross: c.grossAtMid, slippage: c.slippage, chargesFull: c.charges,
  };
}
const trades: Trade[] = shownByOld.map((t, i) => toTrade(t, i));
const costedView = (ts: Trade[]): ReplayCandidate[] => ts.map((t) => ({ ...t, net: t.costed }));
const PERIODS = ["discovery", "holdout"] as const;
const inPeriod = (p: string) => (t: ReplayCandidate) => p === "all" || t.period === p;

const statRow = (label: string, s: ReplayStats, extra: string[] = []) =>
  `| ${label} | ${s.trades}${s.lowConfidence ? " (low)" : ""} | ${s.winPct ?? "-"} | ${s.profitFactor ?? "-"} | ${rs(s.net)} | ${rs(s.avgWin)} | ${rs(s.avgLoss)} | ${rs(s.maxDrawdown)} | ${s.worstLosingStreak} |${extra.map((e) => ` ${e} |`).join("")}`;
const STAT_HEAD = "| Trades | Win % | PF | Net Rs | Avg win | Avg loss | Max DD | Worst losing run |";
const STAT_SEP = "|---:|---:|---:|---:|---:|---:|---:|---:|";

async function main() {
  out(`# Signal-quality backtest study - ${new Date().toISOString().slice(0, 10)}`);
  out();
  out("Net is per 1 lot after charges. \"(low)\" = fewer than 30 trades, low confidence. Model = Black-Scholes prices, not real quotes.");

  // ---------- 1. real-quote signal log ----------
  out("\n## 1. Real-quote signal log (OptionsRadarSignal)");
  const dbHost = (() => { try { return new URL(process.env.DATABASE_URL ?? "").hostname; } catch { return "unknown"; } })();
  const closed = await prisma.optionsRadarSignal.count({ where: { status: "CLOSED", netPnl: { not: null } } });
  out(`Database host: ${dbHost}. Closed signals: ${closed}. ${closed < 30 ? "INSUFFICIENT_DATA (fewer than 30) - steps 2-6 use model prices." : ""}`);
  const realLog = closed >= 30 ? await prisma.optionsRadarSignal.findMany({ where: { status: "CLOSED", netPnl: { not: null } } }) : [];
  if (realLog.length) {
    const byStrat = new Map<string, ReplayCandidate[]>();
    for (const r of realLog) {
      const c = { experiment: r.experiment as ReplayCandidate["experiment"], optionType: r.optionType as "CE" | "PE", rewardRisk: r.rewardRisk };
      const k = strategyOf(c);
      byStrat.set(k, [...(byStrat.get(k) ?? []), { ...c, id: r.id, symbol: r.symbol, date: r.tradeDate, minutes: 0, buyUntil: 0, net: r.netPnl as number, bid: null, ask: null, eventDay: null, period: "log" }]);
    }
    out(`| Strategy ${STAT_HEAD}\n|---${STAT_SEP}`);
    for (const [k, v] of byStrat) out(statRow(k, replayStats(v)));
  }

  // ---------- 2. breakdown by signal type ----------
  out("\n## 2. Breakdown by signal type (model prices, old rules, research charges)");
  const strategies = [...new Set(trades.map((t) => strategyOf(t)))].sort();
  for (const p of [...PERIODS, "all"]) {
    out(`\n### ${p}`);
    out(`| Strategy ${STAT_HEAD}\n|---${STAT_SEP}`);
    for (const k of strategies) out(statRow(k, replayStats(trades.filter((t) => strategyOf(t) === k && inPeriod(p)(t)))));
  }
  const split = (title: string, keyOf: (t: Trade) => string) => {
    out(`\n### By ${title} (all periods; net Rs per strategy, trades in brackets)`);
    const keys = [...new Set(trades.map(keyOf))].sort();
    out(`| Strategy | ${keys.join(" | ")} |\n|---|${keys.map(() => "---:").join("|")}|`);
    for (const k of strategies) {
      out(`| ${k} | ${keys.map((v) => { const s = replayStats(trades.filter((t) => strategyOf(t) === k && keyOf(t) === v)); return `${rs(s.net)} (${s.trades}${s.lowConfidence ? " low" : ""}) PF ${s.profitFactor ?? "-"}`; }).join(" | ")} |`);
    }
    out(`| **All** | ${keys.map((v) => { const s = replayStats(trades.filter((t) => keyOf(t) === v)); return `${rs(s.net)} (${s.trades}) PF ${s.profitFactor ?? "-"}`; }).join(" | ")} |`);
  };
  split("index", (t) => t.symbol);
  out("BANKNIFTY: no trades in the research data (it was not tested) - nothing to report.");
  split("weekday", (t) => `${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(t.raw.weekday) + 1}-${t.raw.weekday === "Sun" ? "Sun (special session)" : t.raw.weekday}`);
  split("event day", (t) => (t.eventDay ? "India HIGH event in session" : "normal day"));

  out(`\n### Realistic costs (${SLIP}% slippage each side + full charges), by period`);
  out("| Strategy | Discovery trades | Discovery net | Discovery PF | Holdout trades | Holdout net | Holdout PF | All net | All PF |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const k of strategies) {
    const ts = costedView(trades.filter((t) => strategyOf(t) === k));
    const d = replayStats(ts.filter(inPeriod("discovery"))), h = replayStats(ts.filter(inPeriod("holdout"))), a = replayStats(ts);
    out(`| ${k} | ${d.trades}${d.lowConfidence ? " (low)" : ""} | ${rs(d.net)} | ${d.profitFactor ?? "-"} | ${h.trades}${h.lowConfidence ? " (low)" : ""} | ${rs(h.net)} | ${h.profitFactor ?? "-"} | ${rs(a.net)} | ${a.profitFactor ?? "-"} |`);
  }
  out("\n### Consistency check: weekday and index, realistic costs, by period (all strategies)");
  out("| Group | Discovery net (trades) PF | Holdout net (trades) PF |\n|---|---:|---:|");
  const groups: Array<[string, (t: Trade) => boolean]> = [
    ...["Mon", "Tue", "Wed", "Thu", "Fri"].map((d) => [d, (t: Trade) => t.raw.weekday === d] as [string, (t: Trade) => boolean]),
    ["Indicator call NIFTY", (t) => strategyOf(t) === "Indicator call" && t.symbol === "NIFTY"], ["Indicator call SENSEX", (t) => strategyOf(t) === "Indicator call" && t.symbol === "SENSEX"],
    ["Expiry day (dte 0)", (t) => t.raw.dte === 0], ["Not expiry day", (t) => t.raw.dte !== 0],
  ];
  for (const [label, f] of groups) {
    const cell = (p: string) => { const st = replayStats(costedView(trades.filter((t) => f(t) && t.period === p))); return `${rs(st.net)} (${st.trades}${st.lowConfidence ? " low" : ""}) PF ${st.profitFactor ?? "-"}`; };
    out(`| ${label} | ${cell("discovery")} | ${cell("holdout")} |`);
  }

  // futures
  out("\n### Futures (latest futures replay run - real futures candles, its own charges)");
  const runs = existsSync("storage/futures-replay") ? readdirSync("storage/futures-replay").filter((d) => existsSync(`storage/futures-replay/${d}/C_Executed_trades.csv`)) : [];
  const latest = runs.sort((a, b) => statSync(`storage/futures-replay/${b}`).mtimeMs - statSync(`storage/futures-replay/${a}`).mtimeMs)[0];
  if (latest) {
    const lines = readFileSync(`storage/futures-replay/${latest}/C_Executed_trades.csv`, "utf8").trim().split("\n");
    const head = lines[0].split(","), idx = (n: string) => head.indexOf(n);
    const rows = lines.slice(1).map((l) => l.split(",")).map((c) => ({ date: c[idx("Entry Time")].slice(0, 10), minutes: hm(c[idx("Entry Time")].slice(11, 16)), dir: c[idx("Direction")], net: Number(c[idx("Net P&L")]) / Math.max(1, Number(c[idx("Lots")])) }));
    const asCand = (r: (typeof rows)[number], i: number): ReplayCandidate => ({ id: `f${i}`, symbol: "FUT", experiment: "INDICATOR", optionType: "CE", date: r.date, minutes: r.minutes, buyUntil: 0, net: r.net, rewardRisk: null, bid: null, ask: null, eventDay: null, period: "holdout" });
    const dates = rows.map((r) => r.date).sort();
    out(`Run ${latest}, ${dates[0]} to ${dates[dates.length - 1]} (all inside the holdout period).`);
    out(`| Futures ${STAT_HEAD}\n|---${STAT_SEP}`);
    for (const d of ["BUY", "SELL"]) out(statRow(`Futures ${d}`, replayStats(rows.map(asCand).filter((_, i) => rows[i].dir === d))));
    out(statRow("Futures all", replayStats(rows.map(asCand))));
  } else out("No futures replay run with executed trades found.");

  // ---------- 3. rule comparison ----------
  out("\n## 3. Rule comparison (model prices)");
  type Flags = Partial<Record<"gapFadeCallsOnly" | "momentumCallsStrongOnly" | "indicatorRequiresPrediction" | "gapFadeBlockOnEventDays" | "oneSignalOnly" | "spreadGate" | "noDuplicateIndexBet", boolean>>;
  const ALL_OFF: Flags = { gapFadeCallsOnly: false, momentumCallsStrongOnly: false, indicatorRequiresPrediction: false, gapFadeBlockOnEventDays: false, oneSignalOnly: false, spreadGate: false, noDuplicateIndexBet: false };
  const allNew: Flags = { gapFadeCallsOnly: true, momentumCallsStrongOnly: true, indicatorRequiresPrediction: true, gapFadeBlockOnEventDays: true, oneSignalOnly: true, spreadGate: true };
  const RULE_SETS: Array<[string, Flags | null]> = [
    ["Old rules", null],
    ["A1 only (Gap Fade calls only)", { gapFadeCallsOnly: true }],
    ["A2 only (Momentum calls STRONG only)", { momentumCallsStrongOnly: true }],
    ["A4 only (no Gap Fade on event days)", { gapFadeBlockOnEventDays: true }],
    ["A5 only (one signal only)", { oneSignalOnly: true }],
    ["No duplicate index bet only", { noDuplicateIndexBet: true }],
    ["All new except A5", { ...allNew, oneSignalOnly: false }],
    ["All new except A1 and A5", { ...allNew, oneSignalOnly: false, gapFadeCallsOnly: false }],
    ["All new except A5, + no duplicate bet", { ...allNew, oneSignalOnly: false, noDuplicateIndexBet: true }],
    ["All new except A1 and A5, + no duplicate bet", { ...allNew, oneSignalOnly: false, gapFadeCallsOnly: false, noDuplicateIndexBet: true }],
    ["All new rules (current defaults)", allNew],
  ];
  const keptBy = new Map<string, Set<string>>();
  for (const [label, flags] of RULE_SETS) keptBy.set(label, new Set((flags ? applyNewRules(trades, { ...env.signalQuality, ...ALL_OFF, ...flags }).kept : trades).map((t) => t.id)));
  const ruleTable = (title: string, view: (ts: Trade[]) => ReplayCandidate[]) => {
    out(`\n### ${title}`);
    out("| Rule set | Holdout trades | Holdout win % | Holdout PF | Holdout net | Holdout max DD | All trades | All PF | All net | All max DD | Discovery net |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const [label] of RULE_SETS) {
      const kept = view(trades.filter((t) => keptBy.get(label)!.has(t.id)));
      const h = replayStats(kept.filter(inPeriod("holdout"))), a = replayStats(kept), d = replayStats(kept.filter(inPeriod("discovery")));
      out(`| ${label} | ${h.trades}${h.lowConfidence ? " (low)" : ""} | ${h.winPct ?? "-"} | ${h.profitFactor ?? "-"} | ${rs(h.net)} | ${rs(h.maxDrawdown)} | ${a.trades} | ${a.profitFactor ?? "-"} | ${rs(a.net)} | ${rs(a.maxDrawdown)} | ${rs(d.net)} |`);
    }
  };
  ruleTable("Research charges (no slippage)", (ts) => ts);
  ruleTable(`Realistic costs (${SLIP}% slippage each side + full charges)`, costedView);
  out("A3 (indicator needs the prediction engine to agree) and B1 (spread) are on in \"all new\" but cannot act here: no prediction or bid / ask in the model data.");

  // ---------- 4. cost realism ----------
  out(`\n## 4. Cost realism per strategy (all periods; slippage ${SLIP}% of premium each side - no bid / ask in model data)`);
  out(`Charges: brokerage Rs ${rates.brokeragePerOrder}/order, STT ${rates.sttSellPercent}% on the sell, exchange ${rates.exchangeTxnPercent}%, SEBI ${rates.sebiFeePercent}%, stamp ${rates.stampDutyBuyPercent}% on the buy, GST ${rates.gstPercent}% (configured rate card).`);
  out("| Strategy | Trades | Gross at model price | Net, research charges | Net, + slippage + full charges | Lost to costs | Lost % of gross | Net if STT is 0.15% | PF realistic |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const k of [...strategies, "All"]) {
    const ts = trades.filter((t) => k === "All" || strategyOf(t) === k);
    const gross = ts.reduce((s, t) => s + t.gross, 0), research = ts.reduce((s, t) => s + t.net, 0), real = ts.reduce((s, t) => s + t.costed, 0), stt = ts.reduce((s, t) => s + t.costedStt015, 0);
    out(`| ${k} | ${ts.length} | ${rs(gross)} | ${rs(research)} | ${rs(real)} | ${rs(gross - real)} | ${gross > 0 ? Math.round((100 * (gross - real)) / gross) + "%" : "n/a (gross <= 0)"} | ${rs(stt)} | ${replayStats(costedView(ts)).profitFactor ?? "-"} |`);
  }

  // real NIFTY quotes vs model on the same trades
  await realQuoteCheck();

  // ---------- 5. entry gates ----------
  out("\n## 5. Entry gates B1 / B2 / B3");
  out("Real bid / ask exists only from 26 Nov 2026 (snapshot archive) - all inside the holdout. There is no real bid / ask in the discovery period, so thresholds cannot be chosen on discovery as required: NOT TESTED. The spreads seen on the real NIFTY trades above are descriptive only.");

  // ---------- 6. exit rules ----------
  exitStudy();

  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, md.join("\n") + "\n");
  console.log(`\nSaved ${OUT}`);
}

// ---------- real NIFTY quotes ----------
async function realQuoteCheck() {
  out("\n### Real NIFTY option quotes vs model prices on the same trades");
  const days = [...new Set(trades.filter((t) => t.symbol === "NIFTY").map((t) => t.date))].filter((d) => existsSync(`storage/nse-fo-bhavcopy/raw/fo_${d.replace(/-/g, "")}.zip`));
  const archive = existsSync(env.snapshotArchive?.dir ?? "storage/snapshot-archive") ? walk(env.snapshotArchive?.dir ?? "storage/snapshot-archive") : [];
  const want = trades.filter((t) => t.symbol === "NIFTY" && days.includes(t.date) && archive.some((f) => f.includes(`/${t.date}.`)));
  if (!want.length) { out("No NIFTY model trade falls on a day with archived real option quotes."); return; }
  const rows: string[] = [];
  const spreads: number[] = [];
  let modelSum = 0, realSum = 0;
  for (const date of [...new Set(want.map((t) => t.date))]) {
    const csv = execFileSync("unzip", ["-p", `storage/nse-fo-bhavcopy/raw/fo_${date.replace(/-/g, "")}.zip`], { maxBuffer: 64 * 1024 * 1024 }).toString().split("\n");
    const h = csv[0].split(","), col = (n: string) => h.indexOf(n);
    const dayTrades = want.filter((t) => t.date === date);
    const keyFor = new Map<string, string>(); // trade id -> instrument key
    for (const t of dayTrades) {
      const expiry = new Date(Date.parse(`${t.date}T00:00:00Z`) + t.raw.dte * 86_400_000).toISOString().slice(0, 10);
      const hit = csv.find((l) => { const c = l.split(","); return c[col("TckrSymb")] === "NIFTY" && c[col("FinInstrmTp")] === "IDO" && c[col("XpryDt")] === expiry && Number(c[col("StrkPric")]) === t.raw.strike && c[col("OptnTp")] === t.optionType; });
      if (hit) keyFor.set(t.id, `NSE_FO|${hit.split(",")[col("FinInstrmId")]}`);
    }
    const keys = new Set(keyFor.values());
    const quotes = new Map<string, Map<number, { bid: number; ask: number; ltp: number }>>(); // key -> IST minute -> quote
    for (const f of archive.filter((x) => x.includes(`/${date}.`))) {
      const rl = createInterface({ input: createReadStream(f).pipe(createGunzip()) });
      for await (const line of rl) {
        const k = line.slice(line.indexOf('"instrumentKey":"') + 17, line.indexOf('","minute"'));
        if (!keys.has(k)) continue;
        const q = JSON.parse(line) as { minute: string; bid: number | null; ask: number | null; ltp: number | null };
        if (!q.bid || !q.ask) continue;
        const m = new Date(Date.parse(q.minute) + 19_800_000); // to IST
        const map = quotes.get(k) ?? new Map();
        map.set(m.getUTCHours() * 60 + m.getUTCMinutes(), { bid: q.bid, ask: q.ask, ltp: q.ltp ?? 0 });
        quotes.set(k, map);
      }
    }
    // The latest quote at or before the minute (no look-ahead), at most 10 minutes old; the archive has minute gaps.
    const near = (map: Map<number, { bid: number; ask: number; ltp: number }> | undefined, minute: number) => { for (let d = 0; d <= 10; d++) { const q = map?.get(minute - d); if (q) return { ...q, ageMin: d }; } return null; };
    for (const t of dayTrades) {
      const k = keyFor.get(t.id), map = k ? quotes.get(k) : undefined;
      const qIn = near(map, t.minutes), qOut = near(map, Math.min(t.exitMinutes ?? CLOSE, 15 * 60 + 15));
      if (!qIn || !qOut) { rows.push(`| ${t.date} ${t.raw.entry_time} | ${strategyOf(t)} ${t.raw.strike} | ${t.entryPremium} | no real quote ${!qIn ? "at entry" : "at exit"} (archive gap) | | | ${rs(t.costed)} | - |`); continue; }
      const spread = (100 * (qIn.ask - qIn.bid)) / qIn.ask;
      spreads.push(spread);
      // Real exit: time / index exits at the real bid then; % target / stop exits at the same % of the real entry, less half the exit spread.
      const reason = String(t.raw.reason);
      const pct = reason.startsWith("BOOK") ? 1.5 : reason.startsWith("STOP") ? 0.7 : null;
      const exitBid = pct ? Math.max(0, ((qIn.ask + qIn.bid) / 2) * pct - (qOut.ask - qOut.bid) / 2) : qOut.bid;
      const real = (exitBid - qIn.ask) * (t.qty ?? 0) - costedNet({ entry: qIn.ask, exit: exitBid, qty: t.qty ?? 0, entryBid: qIn.ask, entryAsk: qIn.ask, exitBid, exitAsk: exitBid }, rates).charges;
      modelSum += t.costed; realSum += real;
      rows.push(`| ${t.date} ${t.raw.entry_time} | ${strategyOf(t)} ${t.raw.strike} | ${t.entryPremium} | ${qIn.bid} / ${qIn.ask}${qIn.ageMin ? ` (${qIn.ageMin} min old)` : ""} | ${spread.toFixed(2)}% | ${reason} | ${rs(t.costed)} | ${rs(real)} |`);
    }
  }
  out("| Trade (IST) | Strategy, strike | Model entry | Real bid / ask | Spread | Exit | Model net (realistic costs) | Real-quote net |\n|---|---|---:|---:|---:|---|---:|---:|");
  for (const r of rows) out(r);
  out(`Total: model ${rs(modelSum)} vs real quotes ${rs(realSum)} over ${spreads.length} trades (low confidence). Spread at entry: median ${spreads.length ? [...spreads].sort((a, b) => a - b)[Math.floor(spreads.length / 2)].toFixed(2) : "-"}%, max ${spreads.length ? Math.max(...spreads).toFixed(2) : "-"}%. SENSEX (BSE) contracts cannot be mapped - no BSE contract list for expired weeks.`);
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith(".gz") ? [p] : []; });
}

// ---------- 6. exit rules ----------
function exitStudy() {
  out("\n## 6. Exit rules (model prices re-simulated on 15-minute bars; realistic costs)");
  const idx = JSON.parse(readFileSync(`${RESEARCH}/index_data.json`, "utf8")) as Record<string, { m15: number[][] }>;
  const bars = new Map<string, Map<number, number[]>>();
  for (const s of ["NIFTY", "SENSEX"]) bars.set(s, new Map(idx[s].m15.map((b) => [b[0], b])));
  const price = (t: Raw, spot: number, minute: number) => blackScholes({ optionType: t.side, spot, strike: t.strike, timeYears: Math.max(t.dte + (CLOSE - minute) / 1440, 0.01) / 365, iv: t.vix / 100, rate: 0.065 })?.price ?? 0;
  const pathOf = (t: Trade): OptionBar[] => {
    const r = t.raw, k = t.entryPremium! / Math.max(price(r, r.entry_spot, t.minutes), 0.01);
    const out: OptionBar[] = [];
    for (let m = t.minutes; m < CLOSE; m += 15) {
      const b = bars.get(t.symbol)!.get(Date.parse(`${t.date}T00:00:00+05:30`) + m * 60_000);
      if (!b) continue;
      const end = m + 15, hi = price(r, b[2], end) * k, lo = price(r, b[3], end) * k, cl = price(r, b[4], end) * k;
      out.push({ endMinutes: end, high: Math.max(hi, lo), low: Math.min(hi, lo), close: cl });
    }
    return out;
  };
  const withBars = trades.filter((t) => bars.get(t.symbol)!.has(Date.parse(`${t.date}T00:00:00+05:30`) + t.minutes * 60_000));
  const paths = new Map(withBars.map((t) => [t.id, pathOf(t)]));
  // validation: indicator trades already use +50% / -30% / 15:15 - the simulator must reproduce them
  const ind = withBars.filter((t) => t.experiment === "INDICATOR");
  const same = ind.filter((t) => Math.abs(simulateExit(t.entryPremium!, paths.get(t.id)!, { targetPercent: 50, stopPercent: 30, exitAtMinutes: 15 * 60 + 15 }).exit - t.exitPremium!) <= Math.max(0.01 * t.exitPremium!, 0.5));
  out(`Simulator check: on indicator trades (live rule +50% / -30% / 15:15) it reproduces ${same.length} of ${ind.length} research exits within 1%. When a bar touches both target and stop, the stop is assumed first.`);
  const rules: Array<[string, ExitRule | null]> = [["Current rules (per strategy: index stop, gain lock, +50%, -30%, 15:15)", null]];
  for (const tp of [30, 50, 70]) for (const sl of [30, 40, 50]) rules.push([`Target +${tp}%, stop -${sl}%, exit 15:15`, { targetPercent: tp, stopPercent: sl, exitAtMinutes: 915 }]);
  for (const at of [14 * 60 + 30, 15 * 60, 915]) rules.push([`Time exit only at ${Math.floor(at / 60)}:${String(at % 60).padStart(2, "0")}`, { targetPercent: null, stopPercent: null, exitAtMinutes: at }]);
  for (const at of [14 * 60 + 30, 15 * 60]) rules.push([`Target +50%, stop -30%, exit ${Math.floor(at / 60)}:${String(at % 60).padStart(2, "0")}`, { targetPercent: 50, stopPercent: 30, exitAtMinutes: at }]);
  const results = rules.map(([label, rule]) => {
    if (!rule) return { label, rule, d: replayStats(costedView(withBars).filter(inPeriod("discovery"))), h: replayStats(costedView(withBars).filter(inPeriod("holdout"))), byStrat: costedView(withBars), skipped: 0 };
    // One position at a time per index and strategy, as in the research: an entry that comes while the previous one is
    // still open under this exit rule is skipped (known at entry time - no look-ahead).
    const openUntil = new Map<string, number>();
    let skipped = 0;
    const ts: ReplayCandidate[] = [];
    for (const t of [...withBars].sort((a, b) => a.date.localeCompare(b.date) || a.minutes - b.minutes)) {
      const key = `${t.date}|${t.symbol}|${t.experiment}`;
      if ((openUntil.get(key) ?? 0) > t.minutes) { skipped++; continue; }
      const ex = simulateExit(t.entryPremium!, paths.get(t.id)!, rule);
      // research labels a target / stop exit with the start of the bar it hit in; a time exit with the exit time
      openUntil.set(key, ex.reason === "TIME" ? ex.atMinutes : ex.atMinutes - 15);
      ts.push({ ...t, net: costedNet({ entry: t.entryPremium!, exit: ex.exit, qty: t.qty! }, rates, SLIP).net, exitMinutes: ex.atMinutes });
    }
    return { label, rule, d: replayStats(ts.filter(inPeriod("discovery"))), h: replayStats(ts.filter(inPeriod("holdout"))), byStrat: ts, skipped };
  });
  out(`Trades with bars: ${withBars.length} of ${trades.length}.`);
  out("Entries are the research's own. A rule that exits later skips entries that came while a trade was still open; a rule that exits earlier cannot add re-entries the research never recorded (its result may be understated).");
  out("| Exit rule | Entries skipped (still open) | Discovery trades | Discovery net | Discovery PF | Discovery max DD | Holdout trades | Holdout net | Holdout PF | Holdout max DD |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const r of results) out(`| ${r.label} | ${r.skipped} | ${r.d.trades} | ${rs(r.d.net)} | ${r.d.profitFactor ?? "-"} | ${rs(r.d.maxDrawdown)} | ${r.h.trades} | ${rs(r.h.net)} | ${r.h.profitFactor ?? "-"} | ${rs(r.h.maxDrawdown)} |`);
  const best = [...results].sort((a, b) => b.d.net - a.d.net)[0];
  const cur = results[0];
  out(`\nChosen on discovery only: **${best.label}** (discovery net ${rs(best.d.net)} vs current ${rs(cur.d.net)}). Holdout, reported once: ${rs(best.h.net)} (PF ${best.h.profitFactor}) vs current rules ${rs(cur.h.net)} (PF ${cur.h.profitFactor}).`);
  const robust = (r: (typeof results)[number]) => {
    const h = r.byStrat.filter((t) => t.period === "holdout");
    const byDay = new Map<string, number>();
    for (const t of h) byDay.set(t.date, (byDay.get(t.date) ?? 0) + t.net);
    const top5 = [...byDay.values()].sort((a, b) => b - a).slice(0, 5).reduce((a, b) => a + b, 0);
    const expiry = h.filter((t) => (t as Trade).raw?.dte === 0).reduce((a, t) => a + t.net, 0);
    const worst = Math.min(...h.map((t) => t.net));
    return `holdout net ${rs(r.h.net)}; without its 5 best days ${rs(r.h.net - top5)}; from expiry-day trades ${rs(expiry)}; worst single trade ${rs(worst)}; avg loss ${rs(r.h.avgLoss)}`;
  };
  out(`Robustness - current rules: ${robust(cur)}.`);
  out(`Robustness - ${best.label}: ${robust(best)}.`);
  out("\nPer strategy, holdout net: current rules vs the discovery choice");
  out("| Strategy | Current | Chosen |\n|---|---:|---:|");
  const strategies = [...new Set(withBars.map((t) => strategyOf(t)))].sort();
  for (const k of strategies) out(`| ${k} | ${rs(replayStats(cur.byStrat.filter((t) => strategyOf(t) === k && t.period === "holdout")).net)} | ${rs(replayStats(best.byStrat.filter((t) => strategyOf(t) === k && t.period === "holdout")).net)} |`);
}

main().catch((err) => { console.error(err); process.exitCode = 1; }).finally(() => disconnectDatabase());
