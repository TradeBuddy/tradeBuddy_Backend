/**
 * Worst-case backtest: are the radar's suggestions still sound when the
 * market is at its worst? Read-only, on stored daily candles.
 *
 *  A. Holding-period sweep - direction accuracy and expectancy per horizon.
 *  B. Tail risk per strategy - worst trade, worst 1% (CVaR), worst loss in ₹
 *     per lot at the real lot size vs the per-trade loss limit.
 *  C. Stress buckets - trades opened before NIFTY's worst windows, on gap
 *     days, in high-vol regimes, and on days the live PANIC gate would fire.
 *  D. The worst NIFTY windows one by one - what the engine was calling.
 *  E. The live PANIC gate replayed - what it would have removed.
 *
 *   npm run backtest:stress
 *   npm run backtest:stress -- --horizons=1,5,20 --stress-horizon=5 --symbols=NIFTY,RELIANCE
 */
import { disconnectDatabase } from "../src/config/database.js";
import { env } from "../src/config/env.js";
import * as candleRepository from "../src/repositories/candle.repository.js";
import * as instrumentRepository from "../src/repositories/instrument.repository.js";
import { DEFAULT_BACKTEST_LOT, runBacktestForSymbol, type BacktestTrade } from "../src/services/backtest.service.js";
import { istDateKey } from "../src/utils/marketHours.js";

function parseArgs(argv: string[]): Record<string, string | true> {
  const args: Record<string, string | true> = {};
  for (const arg of argv) {
    const [key, value] = arg.replace(/^--/, "").split("=");
    args[key] = value ?? true;
  }
  return args;
}

interface Bar {
  open: number;
  close: number;
}
type Series = { dates: string[]; byDate: Map<string, Bar> };

/** Live-engine panic rule (marketState.classifyMarketState + marketRegime VIX spike), replayed on daily bars. */
const PANIC_DAY_DROP = -3;
const PANIC_DROP_WITH_VIX_SPIKE = -1.5;
const VIX_SPIKE_CHANGE = 5;
const VIX_SPIKE_LEVEL = 22;
const GAP_DAY = 1.5;
const INDEX_UNDERLYINGS = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX", "NIFTYNXT50"]);

async function loadSeries(symbol: string, from: Date, to: Date): Promise<Series | null> {
  const instrument = await instrumentRepository.findBySymbolIncludingInactive(symbol);
  if (!instrument) return null;
  const candles = await candleRepository.findRange(instrument.id, "day", from, to);
  const byDate = new Map<string, Bar>();
  for (const candle of candles) byDate.set(istDateKey(candle.timestamp), { open: Number(candle.open), close: Number(candle.close) });
  return { dates: [...byDate.keys()].sort(), byDate };
}

const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;
/** Math.min without spreading - trade lists run to six figures. */
const minOf = (values: number[]) => values.reduce((lowest, value) => (value < lowest ? value : lowest), Number.POSITIVE_INFINITY);
const mean = (values: number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);
const pct = (value: number) => `${round(value * 100, 1)}%`;
const f = (value: number | null, digits = 2) => (value === null || !Number.isFinite(value) ? "-" : round(value, digits).toFixed(digits));
/** Mean of the worst `share` of outcomes (expected shortfall). */
function cvar(values: number[], share: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return mean(sorted.slice(0, Math.max(1, Math.floor(sorted.length * share))));
}
function tStat(values: number[]): number | null {
  if (values.length < 2) return null;
  const m = mean(values);
  const sd = Math.sqrt(values.reduce((sum, value) => sum + (value - m) ** 2, 0) / (values.length - 1));
  return sd > 0 ? m / (sd / Math.sqrt(values.length)) : null;
}

/** A trade with what the market did around it. */
interface Enriched extends BacktestTrade {
  symbol: string;
  spot: number;
  lot: number;
  dayChangePercent: number | null;
  gapPercent: number | null;
  niftyForwardPercent: number | null;
  panicGate: boolean;
  rupeesPerLot: number | null;
}

interface SymbolContext {
  symbol: string;
  series: Series;
  lot: number;
}

function dayMoves(series: Series, date: string): { change: number | null; gap: number | null } {
  const i = series.dates.indexOf(date);
  if (i < 1) return { change: null, gap: null };
  const prev = series.byDate.get(series.dates[i - 1]) as Bar;
  const today = series.byDate.get(date) as Bar;
  return { change: (today.close / prev.close - 1) * 100, gap: (today.open / prev.close - 1) * 100 };
}

function enrich(trade: BacktestTrade, ctx: SymbolContext, nifty: Series, vix: Series | null, horizon: number): Enriched {
  const bar = ctx.series.byDate.get(trade.date);
  const spot = bar?.close ?? Number.NaN;
  const { change, gap } = dayMoves(ctx.series, trade.date);
  const vixMove = vix ? dayMoves(vix, trade.date) : { change: null, gap: null };
  const vixLevel = vix?.byDate.get(trade.date)?.close ?? null;
  const vixSpike = (vixMove.change !== null && vixMove.change >= VIX_SPIKE_CHANGE) || (vixLevel !== null && vixLevel >= VIX_SPIKE_LEVEL);
  const panicGate = change !== null && (change <= PANIC_DAY_DROP || (vixSpike && change <= PANIC_DROP_WITH_VIX_SPIKE));
  const ni = nifty.dates.indexOf(trade.date);
  const niftyForwardPercent =
    ni >= 0 && ni + horizon < nifty.dates.length
      ? ((nifty.byDate.get(nifty.dates[ni + horizon]) as Bar).close / (nifty.byDate.get(nifty.dates[ni]) as Bar).close - 1) * 100
      : null;
  const rupeesPerLot = trade.pnlPercent !== null && Number.isFinite(spot) ? (trade.pnlPercent / 100) * spot * ctx.lot : null;
  return { ...trade, symbol: ctx.symbol, spot, lot: ctx.lot, dayChangePercent: change, gapPercent: gap, niftyForwardPercent, panicGate, rupeesPerLot };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const horizons = (typeof args.horizons === "string" ? args.horizons : "1,3,5,10,20").split(",").map(Number).filter((n) => n > 0);
  const stressHorizon = typeof args["stress-horizon"] === "string" ? Number(args["stress-horizon"]) : 5;
  const lossLimit = env.risk.maxLossPerTradeModerate;
  const symbols =
    typeof args.symbols === "string"
      ? args.symbols.split(",").map((s) => s.trim()).filter(Boolean)
      : [...new Set((await instrumentRepository.findTrackedUnderlyings()).map((i) => i.underlyingSymbol ?? i.symbol).filter((s): s is string => Boolean(s)))];

  const to = new Date();
  const from = new Date(to.getTime() - 2 * 365 * 86_400_000);
  const nifty = await loadSeries("NIFTY", from, to);
  const vix = await loadSeries("INDIA VIX", from, to);
  if (!nifty) throw new Error("NIFTY daily candles are required - sync them first");
  const contexts: SymbolContext[] = [];
  for (const symbol of symbols) {
    // Tradable only - INDIA VIX is tracked as data and has no contracts.
    if (!(await instrumentRepository.hasDerivatives(symbol).catch(() => true))) continue;
    const series = await loadSeries(symbol, from, to);
    if (!series || series.dates.length < 100) continue;
    const lot = (await instrumentRepository.findNearestFuture(symbol).catch(() => null))?.lotSize ?? DEFAULT_BACKTEST_LOT;
    contexts.push({ symbol, series, lot });
  }
  console.log(`\nStress backtest - ${contexts.length} symbols, ${nifty.dates[0]} to ${nifty.dates.at(-1)}, per-trade loss limit ₹${lossLimit} (MODERATE)`);

  // ---------- A. horizon sweep ----------
  console.log("\nA. HOLDING-PERIOD SWEEP (out-of-sample walk-forward)");
  console.log("HORIZON  CALLS   HIT%    COIN±   BRIER   ENGINE EXP%  BEST STRATEGY           EXP%    T-STAT  VERDICT");
  let stress: { decisions: Enriched[]; strategies: Enriched[] } | null = null;
  for (const horizon of horizons) {
    const decisions: Enriched[] = [];
    const strategies: Enriched[] = [];
    for (const ctx of contexts) {
      try {
        const r = await runBacktestForSymbol({ symbol: ctx.symbol, horizonDays: horizon });
        decisions.push(...r.trades.map((t) => enrich(t, ctx, nifty, vix, horizon)));
        strategies.push(...r.strategyTrades.map((t) => enrich(t, ctx, nifty, vix, horizon)));
      } catch {
        // not enough history for this horizon
      }
    }
    const calls = decisions.filter((t) => t.direction === "UP" || t.direction === "DOWN");
    const hit = calls.filter((t) => t.directionHit).length / Math.max(1, calls.length);
    const brier = mean(decisions.map((t) => (t.probabilityUp - (t.returnPercent > 0 ? 1 : 0)) ** 2));
    const engine = decisions.filter((t) => t.pnlPercent !== null).map((t) => t.pnlPercent as number);
    const byStrategy = new Map<string, number[]>();
    for (const t of strategies) if (t.strategy && t.pnlPercent !== null) byStrategy.set(t.strategy, [...(byStrategy.get(t.strategy) ?? []), t.pnlPercent]);
    const best = [...byStrategy].map(([s, v]) => ({ s, exp: mean(v), t: tStat(v) })).sort((a, b) => b.exp - a.exp)[0];
    const band = 1.96 * Math.sqrt(0.25 / Math.max(1, calls.length));
    const edge = hit - 0.5 > band && brier < 0.25 ? "DIRECTION EDGE" : hit - 0.5 < -band ? "ANTI-PREDICTIVE" : "NO EDGE (coin)";
    console.log(
      `${String(horizon).padStart(4)}d   ${String(calls.length).padStart(6)}  ${pct(hit).padStart(6)}  ±${pct(band).padStart(5)}  ${f(brier, 4)}  ${f(mean(engine), 3).padStart(10)}   ${(best?.s ?? "-").padEnd(22)} ${f(best?.exp ?? null, 3).padStart(6)}  ${f(best?.t ?? null).padStart(6)}  ${edge}`
    );
    if (horizon === stressHorizon) stress = { decisions, strategies };
  }
  if (!stress) {
    console.log(`\n--stress-horizon=${stressHorizon} was not in --horizons; nothing more to report.`);
    return;
  }
  const { decisions, strategies } = stress;
  const priced = strategies.filter((t) => t.pnlPercent !== null && t.strategy);

  // ---------- B. tail risk per strategy ----------
  console.log(`\nB. TAIL RISK PER STRATEGY (${stressHorizon}-day hold, real lot sizes)`);
  console.log("STRATEGY            TRADES   EXP%    WORST%   WORST1%  WORST ₹/LOT   OVER ₹LIMIT  STOCKS/INDEX WORST");
  const groups = new Map<string, Enriched[]>();
  for (const t of priced) groups.set(t.strategy as string, [...(groups.get(t.strategy as string) ?? []), t]);
  let breaches = 0;
  for (const [strategy, ts] of [...groups].sort()) {
    const pnls = ts.map((t) => t.pnlPercent as number);
    const rupees = ts.map((t) => t.rupeesPerLot).filter((v): v is number => v !== null);
    const worst = ts.reduce((a, b) => ((a.rupeesPerLot ?? 0) < (b.rupeesPerLot ?? 0) ? a : b));
    const over = rupees.filter((v) => v < -lossLimit).length;
    breaches += over;
    console.log(
      `${strategy.padEnd(18)} ${String(ts.length).padStart(7)}  ${f(mean(pnls), 3).padStart(6)}  ${f(minOf(pnls)).padStart(7)}  ${f(cvar(pnls, 0.01)).padStart(7)}  ${f(minOf(rupees), 0).padStart(11)}  ${String(over).padStart(11)}  ${worst.symbol} ${worst.date}`
    );
  }

  // ---------- C. stress buckets ----------
  const crashCut = [...new Set(decisions.map((t) => t.niftyForwardPercent).filter((v): v is number => v !== null))].sort((a, b) => a - b);
  const worst5 = crashCut[Math.floor(crashCut.length * 0.05)] ?? -Infinity;
  const buckets: Array<[string, (t: Enriched) => boolean]> = [
    ["All days", () => true],
    [`NIFTY worst 5% ${stressHorizon}d windows (≤${f(worst5, 1)}%)`, (t) => t.niftyForwardPercent !== null && t.niftyForwardPercent <= worst5],
    [`Gap days (|gap| ≥ ${GAP_DAY}%)`, (t) => t.gapPercent !== null && Math.abs(t.gapPercent) >= GAP_DAY],
    ["High-vol regimes", (t) => (t.regime ?? "").endsWith("HIGH_VOL")],
    ["Bear regimes", (t) => (t.regime ?? "").startsWith("BEAR")],
    ["Days the PANIC gate fires", (t) => t.panicGate],
  ];
  console.log(`\nC. STRESS BUCKETS (${stressHorizon}-day hold)`);
  console.log("BUCKET                                   ENGINE CALLS  UP-CALL SHARE  HIT%    STRATEGY TRADES  AVG%     WORST1%  WIN%");
  for (const [name, test] of buckets) {
    const d = decisions.filter(test);
    const calls = d.filter((t) => t.direction === "UP" || t.direction === "DOWN");
    const s = priced.filter(test);
    const pnls = s.map((t) => t.pnlPercent as number);
    console.log(
      `${name.padEnd(40)} ${String(calls.length).padStart(12)}  ${pct(calls.filter((t) => t.direction === "UP").length / Math.max(1, calls.length)).padStart(13)}  ${pct(calls.filter((t) => t.directionHit).length / Math.max(1, calls.length)).padStart(6)}  ${String(s.length).padStart(15)}  ${f(mean(pnls), 3).padStart(7)}  ${f(cvar(pnls, 0.01)).padStart(7)}  ${pct(pnls.filter((p) => p > 0).length / Math.max(1, pnls.length)).padStart(6)}`
    );
  }

  // ---------- D. worst NIFTY windows ----------
  console.log(`\nD. THE 10 WORST NIFTY ${stressHorizon}-DAY WINDOWS - WHAT THE ENGINE WAS CALLING`);
  console.log("DECISION DAY  NIFTY FWD   UP  DOWN  NEUTRAL  UNCERTAIN  STRATEGY AVG%  WORST ₹/LOT  PANIC GATE ON (symbols)");
  const byDay = new Map<string, Enriched[]>();
  for (const t of decisions) if (t.niftyForwardPercent !== null) byDay.set(t.date, [...(byDay.get(t.date) ?? []), t]);
  const worstDays = [...byDay].sort((a, b) => (a[1][0].niftyForwardPercent as number) - (b[1][0].niftyForwardPercent as number)).slice(0, 10);
  for (const [day, ts] of worstDays) {
    const count = (dir: string) => ts.filter((t) => t.direction === dir).length;
    const s = priced.filter((t) => t.date === day);
    const worstRupees = minOf(s.map((t) => t.rupeesPerLot ?? 0));
    console.log(
      `${day}    ${f(ts[0].niftyForwardPercent, 1).padStart(6)}%  ${String(count("UP")).padStart(4)}  ${String(count("DOWN")).padStart(4)}  ${String(count("NEUTRAL")).padStart(7)}  ${String(count("UNCERTAIN")).padStart(9)}  ${f(mean(s.map((t) => t.pnlPercent as number)), 3).padStart(12)}  ${f(s.length ? worstRupees : null, 0).padStart(11)}  ${ts.filter((t) => t.panicGate).length}/${ts.length}`
    );
  }

  // ---------- E. live PANIC gate replayed ----------
  const kept = priced.filter((t) => !t.panicGate);
  const removed = priced.filter((t) => t.panicGate);
  const allP = priced.map((t) => t.pnlPercent as number);
  const keptP = kept.map((t) => t.pnlPercent as number);
  console.log("\nE. LIVE PANIC GATE REPLAYED (removes trades opened on panic days)");
  console.log(`   without gate: ${priced.length} trades, avg ${f(mean(allP), 3)}%, worst 1% ${f(cvar(allP, 0.01))}%, worst ${f(minOf(allP))}%`);
  console.log(`   with gate:    ${kept.length} trades, avg ${f(mean(keptP), 3)}%, worst 1% ${f(cvar(keptP, 0.01))}%, worst ${f(keptP.length ? minOf(keptP) : null)}%`);
  console.log(`   removed:      ${removed.length} trades, avg ${f(removed.length ? mean(removed.map((t) => t.pnlPercent as number)) : null, 3)}%`);

  console.log("\nSUMMARY");
  console.log(` - Trades losing more than the ₹${lossLimit} per-trade limit (per lot, real lot size): ${breaches}`);
  console.log(` - Indices tested: ${contexts.filter((c) => INDEX_UNDERLYINGS.has(c.symbol)).length}, stocks: ${contexts.filter((c) => !INDEX_UNDERLYINGS.has(c.symbol)).length}`);
  console.log(" - Premiums are MODELLED (Black-Scholes at VIX for indices, realized vol for stocks - no stock IV history yet); every structure is defined-risk and held to its synthetic expiry.");
  console.log(" - The live engine's other gates (events, gap-mode, liquidity, expected edge) need intraday/option data and are not replayed here, so live suggestions are a subset of these trades.");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => void disconnectDatabase());
