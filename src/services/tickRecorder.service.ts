import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { env } from "../config/env.js";
import type { MarketTick } from "../models/market.model.js";
import { istDateKey } from "../utils/marketHours.js";
import { logger } from "../utils/logger.js";
import * as marketService from "./market.service.js";

/**
 * Every accepted feed tick, kept on disk: a tick-level scalper entry rule (Phase 3) can only be built once there is
 * tick history to validate it on - the per-minute snapshots are far too coarse for a ten-minute trade.
 *
 * One file per IST day, `<dir>/<YYYY-MM-DD>.jsonl.gz`, appended every flushIntervalMs as its own gzip member (a
 * multi-member gzip - `zcat` and zlib.gunzipSync read the whole day back). One line per tick:
 *   [epochMs, instrumentKey, ltp, bid, ask, bidQty, askQty, volume]           (UNDERLYING)
 *   [epochMs, instrumentKey, ltp, bid, ask, bidQty, askQty, volume, oi, iv]   (ALL - options included)
 * A write that fails drops that batch and is logged; it never holds ticks in memory without bound.
 */
export type TickRow = [number, string, number, number | null, number | null, number | null, number | null, number | null, ...Array<number | null>];

const UNDERLYING = /_(INDEX|EQ)\|/;
/** Most ticks held between flushes - a stalled disk drops the oldest instead of growing without limit. */
const MAX_BUFFERED = 500_000;

let buffer: Array<{ day: string; line: string }> = [];
let flushing: Promise<void> | null = null;
let timer: NodeJS.Timeout | null = null;
let unsubscribe: (() => void) | null = null;
let dropped = 0;

export function tickRow(tick: MarketTick, mode: "UNDERLYING" | "ALL"): TickRow | null {
  const underlying = UNDERLYING.test(tick.instrumentKey);
  if (mode === "UNDERLYING" && !underlying) return null;
  if (!Number.isFinite(tick.ltp)) return null;
  const row: TickRow = [tick.capturedAt.getTime(), tick.instrumentKey, tick.ltp, tick.bid, tick.ask, tick.bidQty, tick.askQty, tick.volume];
  if (mode === "ALL") row.push(tick.oi, tick.iv);
  return row;
}

export function recordTick(tick: MarketTick, mode = env.tickRecording.mode): void {
  if (mode === "OFF") return;
  const row = tickRow(tick, mode);
  if (!row) return;
  if (buffer.length >= MAX_BUFFERED) {
    buffer.shift();
    dropped++;
  }
  buffer.push({ day: istDateKey(tick.capturedAt), line: JSON.stringify(row) });
}

/** Writes what's buffered, one gzip member per day file. */
export function flushTicks(dir = env.tickRecording.dir): Promise<void> {
  if (flushing) return flushing;
  if (buffer.length === 0) return Promise.resolve();
  const batch = buffer;
  buffer = [];
  flushing = (async () => {
    try {
      await mkdir(dir, { recursive: true });
      const byDay = new Map<string, string[]>();
      for (const { day, line } of batch) {
        const lines = byDay.get(day);
        if (lines) lines.push(line);
        else byDay.set(day, [line]);
      }
      for (const [day, lines] of byDay) await appendFile(path.join(dir, `${day}.jsonl.gz`), gzipSync(`${lines.join("\n")}\n`));
      if (dropped > 0) {
        logger.warn({ dropped }, "Tick recorder dropped ticks while the disk was behind");
        dropped = 0;
      }
    } catch (error) {
      logger.warn({ error, ticks: batch.length }, "Tick recorder failed to write a batch - dropped");
    } finally {
      flushing = null;
    }
  })();
  return flushing;
}

export function startTickRecorder(): void {
  if (env.tickRecording.mode === "OFF" || unsubscribe) return;
  unsubscribe = marketService.onTick((tick) => recordTick(tick));
  timer = setInterval(() => void flushTicks(), env.tickRecording.flushIntervalMs);
  logger.info({ mode: env.tickRecording.mode, dir: env.tickRecording.dir }, "Tick recorder started");
}

export async function stopTickRecorder(): Promise<void> {
  unsubscribe?.();
  unsubscribe = null;
  if (timer) clearInterval(timer);
  timer = null;
  await flushTicks();
}

/** Test hook. */
export function resetTickRecorder(): void {
  buffer = [];
  dropped = 0;
  flushing = null;
}
