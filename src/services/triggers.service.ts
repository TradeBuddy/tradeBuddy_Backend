import { logger } from "../utils/logger.js";
import type { MarketTick } from "../models/market.model.js";
import type { IntradayState } from "./intradayBars.service.js";

/**
 * Event-driven revalidation (audit §§13, 37, 60): the Radar's periodic scan
 * is a heartbeat, not the only way to react. Tick-level detectors fire a
 * trigger for one underlying the moment something material happens, and
 * that symbol is re-evaluated immediately (debounced) with the trigger
 * recorded in its change log.
 */
export type TriggerType =
  | "VWAP_BREAK"
  | "BOX_BREAKOUT"
  | "BOX_BREAKDOWN"
  | "VELOCITY_SPIKE"
  | "VOLUME_SPIKE"
  | "LEVEL_BREAK"
  | "NEW_DAY_EXTREME"
  | "OI_SPIKE"
  | "IV_JUMP"
  | "SPREAD_WIDENING"
  | "EXPIRY_APPROACHING"
  | "NEWS";

interface UnderlyingMemory {
  vwapSide: number | null;
  boxBreak: "UP" | "DOWN" | null;
  lastLtp: number | null;
  dayHigh: number | null;
  dayLow: number | null;
}

interface OptionMemory {
  oi: number;
  iv: number | null;
  t: number;
}

const VELOCITY_SPIKE_PCT_PER_MIN = 0.1;
const VOLUME_SPIKE_RATIO = 2.5;
const OI_SPIKE_FRACTION = 0.05;
const IV_JUMP_FRACTION = 0.1;
const OPTION_BASELINE_MS = 60_000;
/** A quote's bid/ask spread (% of mid) at least this multiple of its recent baseline, and at least MIN_WIDE_SPREAD_PCT. */
const SPREAD_WIDENING_RATIO = 2;
const MIN_WIDE_SPREAD_PCT = 2;
/** IST wall-clock minute (since midnight) at which expiry-day positions are revalidated (14:30). */
const EXPIRY_CHECK_IST_MINUTE = 14 * 60 + 30;

/** Pure-ish detector with per-instrument memory; returns the triggers a tick crosses. */
export class TriggerDetector {
  private readonly underlyings = new Map<string, UnderlyingMemory>();
  private readonly options = new Map<string, OptionMemory>();
  private readonly spreads = new Map<string, number>();

  underlyingTick(key: string, tick: Pick<MarketTick, "ltp" | "vwap" | "dayHigh" | "dayLow">, bars: IntradayState | null, levels?: { support: number | null; resistance: number | null }): TriggerType[] {
    const memory = this.underlyings.get(key) ?? { vwapSide: null, boxBreak: null, lastLtp: null, dayHigh: null, dayLow: null };
    const fired: TriggerType[] = [];

    if (tick.vwap) {
      const side = Math.sign(tick.ltp - tick.vwap);
      if (memory.vwapSide !== null && side !== 0 && side !== memory.vwapSide) fired.push("VWAP_BREAK");
      if (side !== 0) memory.vwapSide = side;
    }
    if (bars) {
      if (bars.boxBreak && bars.boxBreak !== memory.boxBreak) fired.push(bars.boxBreak === "UP" ? "BOX_BREAKOUT" : "BOX_BREAKDOWN");
      memory.boxBreak = bars.boxBreak;
      if (bars.velocityPctPerMin !== null && Math.abs(bars.velocityPctPerMin) >= VELOCITY_SPIKE_PCT_PER_MIN) fired.push("VELOCITY_SPIKE");
      if (bars.volumeSurge !== null && bars.volumeSurge >= VOLUME_SPIKE_RATIO) fired.push("VOLUME_SPIKE");
    }
    // Support / resistance the last evaluation used, crossed since the previous tick.
    if (levels && memory.lastLtp !== null) {
      const brokeSupport = levels.support !== null && memory.lastLtp >= levels.support && tick.ltp < levels.support;
      const brokeResistance = levels.resistance !== null && memory.lastLtp <= levels.resistance && tick.ltp > levels.resistance;
      if (brokeSupport || brokeResistance) fired.push("LEVEL_BREAK");
    }
    memory.lastLtp = tick.ltp;
    if (tick.dayHigh && memory.dayHigh !== null && tick.dayHigh > memory.dayHigh) fired.push("NEW_DAY_EXTREME");
    if (tick.dayLow && memory.dayLow !== null && tick.dayLow < memory.dayLow) fired.push("NEW_DAY_EXTREME");
    memory.dayHigh = tick.dayHigh ?? memory.dayHigh;
    memory.dayLow = tick.dayLow ?? memory.dayLow;

    this.underlyings.set(key, memory);
    return [...new Set(fired)];
  }

  optionTick(key: string, tick: Pick<MarketTick, "oi" | "iv"> & Partial<Pick<MarketTick, "bid" | "ask">>, t: number, oiFresh = true): TriggerType[] {
    const fired: TriggerType[] = [];
    // §50 spread widening - checked on every quote, not only fresh OI prints.
    const spreadPct = tick.bid && tick.ask && tick.ask >= tick.bid ? ((tick.ask - tick.bid) / ((tick.ask + tick.bid) / 2)) * 100 : null;
    if (spreadPct !== null) {
      const baseline = this.spreads.get(key);
      if (baseline !== undefined && spreadPct >= MIN_WIDE_SPREAD_PCT && spreadPct >= baseline * SPREAD_WIDENING_RATIO) fired.push("SPREAD_WIDENING");
      // Slow-moving baseline so one wide print doesn't reset what "normal" is.
      this.spreads.set(key, baseline === undefined ? spreadPct : baseline * 0.95 + spreadPct * 0.05);
    }
    if (!oiFresh || !tick.oi) return fired;
    const memory = this.options.get(key);
    if (!memory) {
      this.options.set(key, { oi: tick.oi, iv: tick.iv, t });
      return fired;
    }
    if (Math.abs(tick.oi - memory.oi) / memory.oi >= OI_SPIKE_FRACTION) fired.push("OI_SPIKE");
    if (tick.iv && memory.iv && Math.abs(tick.iv / memory.iv - 1) >= IV_JUMP_FRACTION) fired.push("IV_JUMP");
    // Roll the baseline once a minute so a slow drift doesn't accumulate into a "spike".
    if (t - memory.t >= OPTION_BASELINE_MS || fired.some((item) => item === "OI_SPIKE" || item === "IV_JUMP")) this.options.set(key, { oi: tick.oi, iv: tick.iv, t });
    return fired;
  }
}

/**
 * §50 "expiry approaches": on an expiry day, once the IST clock passes
 * 14:30, every underlying expiring today is revalidated exactly once.
 * Returns the symbols to fire for; remembers which days already fired.
 */
export class ExpiryClock {
  private readonly firedDays = new Set<string>();

  due(now: number, nearestExpiryBySymbol: Map<string, string>): string[] {
    const ist = new Date(now + 330 * 60_000);
    const day = ist.toISOString().slice(0, 10);
    const minute = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    if (minute < EXPIRY_CHECK_IST_MINUTE || this.firedDays.has(day)) return [];
    this.firedDays.add(day);
    return [...nearestExpiryBySymbol.entries()].filter(([, expiry]) => expiry.slice(0, 10) === day).map(([symbol]) => symbol);
  }
}
/**
 * Debounced dispatcher: at most one revalidation in flight per symbol, and
 * no more than one per DEBOUNCE_MS - repeated triggers during a busy move
 * collapse into the next evaluation (with all trigger names recorded).
 *
 * Across symbols, at most `maxConcurrent` run at once; the rest wait in line (their triggers still collapse). A broad
 * market move fires dozens of symbols in the same second - run all together, they froze the server for everything
 * else (requests, websockets, the trade monitor) on a small VPS.
 */
export class TriggerDispatcher {
  private readonly inFlight = new Set<string>();
  private readonly pending = new Map<string, Set<TriggerType>>();
  private readonly lastRun = new Map<string, number>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** Symbols due to run, waiting for a free slot - oldest first, each once. */
  private readonly queue: string[] = [];

  constructor(
    private readonly revalidate: (symbol: string, trigger: string) => Promise<unknown>,
    private readonly debounceMs = 2_000,
    private readonly enabled: () => boolean = () => true,
    private readonly maxConcurrent = 2
  ) {}

  fire(symbol: string, triggers: TriggerType[]): void {
    if (triggers.length === 0 || !this.enabled()) return;
    const set = this.pending.get(symbol) ?? new Set<TriggerType>();
    for (const trigger of triggers) set.add(trigger);
    this.pending.set(symbol, set);
    this.schedule(symbol);
  }

  /** Symbols running now and waiting for a slot - for logs and tests. */
  load(): { running: number; waiting: number } {
    return { running: this.inFlight.size, waiting: this.queue.length };
  }

  private schedule(symbol: string): void {
    if (this.inFlight.has(symbol) || this.timers.has(symbol) || this.queue.includes(symbol)) return;
    const wait = Math.max(0, (this.lastRun.get(symbol) ?? 0) + this.debounceMs - Date.now());
    this.timers.set(
      symbol,
      setTimeout(() => {
        this.timers.delete(symbol);
        this.queue.push(symbol);
        this.drain();
      }, wait)
    );
  }

  private drain(): void {
    while (this.inFlight.size < this.maxConcurrent && this.queue.length > 0) void this.run(this.queue.shift() as string);
  }

  private async run(symbol: string): Promise<void> {
    const triggers = this.pending.get(symbol);
    if (!triggers?.size) return;
    this.pending.delete(symbol);
    this.inFlight.add(symbol);
    this.lastRun.set(symbol, Date.now());
    try {
      await this.revalidate(symbol, [...triggers].join("+"));
    } catch (error) {
      logger.warn({ error, symbol }, "Triggered revalidation failed");
    } finally {
      this.inFlight.delete(symbol);
      if (this.pending.get(symbol)?.size) this.schedule(symbol);
      this.drain();
    }
  }

  /** Test hook. */
  stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.queue.length = 0;
  }
}
