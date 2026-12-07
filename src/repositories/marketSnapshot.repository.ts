import type { MarketSnapshot } from "@prisma/client";
import { prisma } from "../config/database.js";
import { logger } from "../utils/logger.js";
import { DatabaseError } from "../utils/errors.js";
import type { MarketTick } from "../models/market.model.js";

// Raw SQL and time zones: "capturedAt" is `timestamp without time zone` holding UTC (how Prisma writes it), but a
// Date parameter in $queryRaw arrives as timestamptz, and Postgres compares the two in the *session* time zone. On a
// server whose time zone isn't UTC (e.g. Asia/Kolkata) every window was shifted by the offset - a 15-minute window
// came back empty. So each raw window is written as `(${date}::timestamptz AT TIME ZONE 'UTC')`, correct in any
// session time zone. The ORM (findMany / deleteMany) is unaffected.

/**
 * iv/delta/gamma/theta/vega/rho are @db.Decimal(8, 4) - Postgres rejects the
 * whole insert if any single value's absolute value is >= 10^4. Upstox's
 * feed occasionally emits a garbage/outlier greek for an illiquid contract
 * (seen in practice), which would otherwise fail this entire batch (1000+
 * rows) on every persistence cycle. Null out just the offending field
 * instead of losing the whole batch.
 */
const DECIMAL_8_4_LIMIT = 10_000;

function clampToDecimal84(value: number | null, field: string, instrumentKey: string): number | null {
  if (value === null) {
    return null;
  }

  if (!Number.isFinite(value) || Math.abs(value) >= DECIMAL_8_4_LIMIT) {
    logger.warn({ instrumentKey, field, value }, "Discarding out-of-range market snapshot value");
    return null;
  }

  return value;
}

export async function createMany(
  instrumentIdByKey: Map<string, string>,
  ticks: MarketTick[]
): Promise<void> {
  const rows = ticks
    .filter((tick) => instrumentIdByKey.has(tick.instrumentKey))
    .map((tick) => ({
      instrumentId: instrumentIdByKey.get(tick.instrumentKey) as string,
      ltp: tick.ltp,
      bid: tick.bid,
      ask: tick.ask,
      bidQty: tick.bidQty,
      askQty: tick.askQty,
      volume: tick.volume !== null ? BigInt(tick.volume) : null,
      oi: tick.oi !== null ? BigInt(tick.oi) : null,
      changeInOi: tick.changeInOi !== null ? BigInt(tick.changeInOi) : null,
      iv: clampToDecimal84(tick.iv, "iv", tick.instrumentKey),
      delta: clampToDecimal84(tick.delta, "delta", tick.instrumentKey),
      gamma: clampToDecimal84(tick.gamma, "gamma", tick.instrumentKey),
      theta: clampToDecimal84(tick.theta, "theta", tick.instrumentKey),
      vega: clampToDecimal84(tick.vega, "vega", tick.instrumentKey),
      rho: clampToDecimal84(tick.rho, "rho", tick.instrumentKey),
      underlyingPrice: tick.underlyingPrice,
      capturedAt: tick.capturedAt,
    }));

  if (rows.length === 0) {
    return;
  }

  try {
    await prisma.marketSnapshot.createMany({ data: rows });
  } catch (error) {
    logger.error({ error, count: rows.length }, "Failed to persist market snapshots");
    throw new DatabaseError("Failed to persist market snapshots");
  }
}

export interface OiBaselineRow {
  instrumentKey: string;
  /** Last positive OI recorded before the session started - the previous session's closing OI. */
  prevOi: bigint | null;
  /** First positive OI recorded this session, and when. */
  firstOi: bigint | null;
  firstAt: Date | null;
}

/**
 * Change-in-OI baselines for specific instruments: previous-session closing
 * OI and this session's first OI. Two index probes per instrument (LATERAL
 * + LIMIT 1 on (instrumentId, capturedAt)) - never a scan of today's rows.
 */
export async function findOiBaselines(instrumentKeys: string[], sessionStart: Date): Promise<OiBaselineRow[]> {
  if (instrumentKeys.length === 0) return [];
  try {
    return await prisma.$queryRaw<OiBaselineRow[]>`
      SELECT i."instrumentKey",
        prev."oi" AS "prevOi",
        first."oi" AS "firstOi",
        first."capturedAt" AS "firstAt"
      FROM "Instrument" i
      LEFT JOIN LATERAL (
        SELECT m."oi" FROM "MarketSnapshot" m
        WHERE m."instrumentId" = i."id" AND m."capturedAt" < (${sessionStart}::timestamptz AT TIME ZONE 'UTC') AND m."oi" > 0
        ORDER BY m."capturedAt" DESC LIMIT 1
      ) prev ON TRUE
      LEFT JOIN LATERAL (
        SELECT m."oi", m."capturedAt" FROM "MarketSnapshot" m
        WHERE m."instrumentId" = i."id" AND m."capturedAt" >= (${sessionStart}::timestamptz AT TIME ZONE 'UTC') AND m."oi" > 0
        ORDER BY m."capturedAt" ASC LIMIT 1
      ) first ON TRUE
      WHERE i."instrumentKey" = ANY(${instrumentKeys}::text[])
    `;
  } catch (error) {
    logger.error({ error, count: instrumentKeys.length }, "Failed to load OI baselines");
    throw new DatabaseError("Failed to load OI baselines");
  }
}

export interface SeriesPoint {
  instrumentId: string;
  minute: Date;
  ltp: number;
  oi: number | null;
  volume: number | null;
}

/**
 * One row per instrument per minute (the minute's last snapshot) in
 * [from, to) - the OI state engine's history for warm-up after a restart
 * and for historical validation. Downsampled in SQL so a multi-day range
 * doesn't ship every 15-second row.
 */
export async function findMinuteSeries(instrumentIds: string[], from: Date, to: Date): Promise<SeriesPoint[]> {
  if (instrumentIds.length === 0) return [];
  try {
    const rows = await prisma.$queryRaw<Array<{ instrumentId: string; minute: Date; ltp: unknown; oi: unknown; volume: unknown }>>`
      SELECT DISTINCT ON (m."instrumentId", date_trunc('minute', m."capturedAt"))
        m."instrumentId", date_trunc('minute', m."capturedAt") AS "minute", m."ltp", m."oi", m."volume"
      FROM "MarketSnapshot" m
      WHERE m."instrumentId" = ANY(${instrumentIds}::text[]) AND m."capturedAt" >= (${from}::timestamptz AT TIME ZONE 'UTC') AND m."capturedAt" < (${to}::timestamptz AT TIME ZONE 'UTC')
      ORDER BY m."instrumentId", date_trunc('minute', m."capturedAt"), m."capturedAt" DESC
    `;
    return rows.map((row) => ({
      instrumentId: row.instrumentId,
      minute: row.minute,
      ltp: Number(row.ltp),
      oi: row.oi === null ? null : Number(row.oi),
      volume: row.volume === null ? null : Number(row.volume),
    }));
  } catch (error) {
    logger.error({ error, count: instrumentIds.length }, "Failed to load minute series");
    throw new DatabaseError("Failed to load minute series");
  }
}

export async function findLatestByInstrumentId(instrumentId: string) {
  try {
    return await prisma.marketSnapshot.findFirst({
      where: { instrumentId },
      orderBy: { capturedAt: "desc" },
    });
  } catch (error) {
    logger.error({ error, instrumentId }, "Failed to find latest market snapshot");
    throw new DatabaseError("Failed to fetch market snapshot");
  }
}

/** Batched version of findLatestByInstrumentId, for bulk endpoints that need many instruments at once. */
export async function findLatestByInstrumentIds(
  instrumentIds: string[]
): Promise<Map<string, MarketSnapshot>> {
  if (instrumentIds.length === 0) {
    return new Map();
  }

  try {
    // NOT `findMany({ orderBy, distinct })`: Prisma applies `distinct` in memory,
    // so that fetched EVERY snapshot of these instruments (millions of rows -
    // 7s+ here) just to keep one each, which stalled /market and the option
    // chain whenever an instrument had no live tick yet. One index probe per
    // instrument (LATERAL + LIMIT 1 on the (instrumentId, capturedAt DESC)
    // index) picks the latest row's id in milliseconds; the rows themselves
    // are then loaded by primary key so callers still get typed model rows.
    const latest = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT s."id"
      FROM unnest(${instrumentIds}::text[]) AS i("instrumentId")
      CROSS JOIN LATERAL (
        SELECT m."id"
        FROM "MarketSnapshot" m
        WHERE m."instrumentId" = i."instrumentId"
        ORDER BY m."capturedAt" DESC
        LIMIT 1
      ) s
    `;

    if (latest.length === 0) {
      return new Map();
    }

    const snapshots = await prisma.marketSnapshot.findMany({
      where: { id: { in: latest.map((row) => row.id) } },
    });

    return new Map(snapshots.map((snapshot) => [snapshot.instrumentId, snapshot]));
  } catch (error) {
    logger.error({ error, count: instrumentIds.length }, "Failed to find latest market snapshots");
    throw new DatabaseError("Failed to fetch market snapshots");
  }
}

export interface RecordedOptionQuote {
  underlyingSymbol: string;
  optionType: "CE" | "PE";
  strike: number;
  expiry: Date;
  bid: number;
  ask: number;
  underlyingPrice: number;
  capturedAt: Date;
}

/**
 * Recorded two-sided option quotes for the backtest's pricing check, a few
 * per contract across recently listed contracts. Sampled per instrument
 * through the (instrumentId, capturedAt) index - this table is too large to
 * sort globally.
 */
export async function sampleRecordedOptionQuotes(options: { underlyingSymbol?: string; contracts?: number; perContract?: number } = {}): Promise<RecordedOptionQuote[]> {
  const contracts = options.contracts ?? 400;
  const perContract = options.perContract ?? 5;
  try {
    const rows = await prisma.$queryRaw<Array<{ underlyingSymbol: string; optionType: string; strike: unknown; expiry: Date; bid: unknown; ask: unknown; underlyingPrice: unknown; capturedAt: Date }>>`
      SELECT i."underlyingSymbol", i."optionType"::text AS "optionType", i.strike, i.expiry, s.bid, s.ask, s."underlyingPrice", s."capturedAt"
      FROM (
        SELECT id, "underlyingSymbol", "optionType", strike, expiry FROM "Instrument"
        WHERE "instrumentType"::text = 'OPTION' AND expiry IS NOT NULL AND strike IS NOT NULL
          AND (${options.underlyingSymbol ?? null}::text IS NULL OR "underlyingSymbol" = ${options.underlyingSymbol ?? null}::text)
        ORDER BY expiry DESC LIMIT ${contracts}
      ) i
      CROSS JOIN LATERAL (
        SELECT bid, ask, "underlyingPrice", "capturedAt" FROM "MarketSnapshot" m
        WHERE m."instrumentId" = i.id AND m.bid > 0 AND m.ask > 0 AND m."underlyingPrice" IS NOT NULL
        ORDER BY m."capturedAt" DESC LIMIT ${perContract}
      ) s`;
    return rows.map((row) => ({
      underlyingSymbol: row.underlyingSymbol,
      optionType: row.optionType as "CE" | "PE",
      strike: Number(row.strike),
      expiry: row.expiry,
      bid: Number(row.bid),
      ask: Number(row.ask),
      underlyingPrice: Number(row.underlyingPrice),
      capturedAt: row.capturedAt,
    }));
  } catch (error) {
    logger.error({ error }, "Failed to sample recorded option quotes");
    throw new DatabaseError("Failed to sample recorded option quotes");
  }
}

/** One archived minute: the last snapshot an instrument had in that minute, every column kept. */
export interface ArchiveRow {
  instrumentId: string;
  instrumentKey: string | null;
  minute: string;
  capturedAt: string;
  ltp: number;
  bid: number | null;
  ask: number | null;
  bidQty: number | null;
  askQty: number | null;
  volume: number | null;
  oi: number | null;
  changeInOi: number | null;
  iv: number | null;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  rho: number | null;
  underlyingPrice: number | null;
}

const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

/**
 * Every instrument that has snapshots - a skip-scan over the (instrumentId,
 * capturedAt) index, so it's one index probe per instrument instead of a scan
 * of the whole (possibly huge) table.
 */
export async function listInstrumentIdsWithSnapshots(): Promise<string[]> {
  try {
    const rows = await prisma.$queryRaw<Array<{ instrumentId: string }>>`
      WITH RECURSIVE ids AS (
        (SELECT "instrumentId" FROM "MarketSnapshot" ORDER BY "instrumentId" LIMIT 1)
        UNION ALL
        SELECT (SELECT m."instrumentId" FROM "MarketSnapshot" m WHERE m."instrumentId" > ids."instrumentId" ORDER BY m."instrumentId" LIMIT 1)
        FROM ids WHERE ids."instrumentId" IS NOT NULL
      )
      SELECT "instrumentId" FROM ids WHERE "instrumentId" IS NOT NULL`;
    return rows.map((row) => row.instrumentId);
  } catch (error) {
    logger.error({ error }, "Failed to list instruments with snapshots");
    throw new DatabaseError("Failed to list instruments with snapshots");
  }
}

/**
 * Oldest snapshot the archive can still move, across these instruments: an
 * instrument's oldest row, counted only when the instrument has a newer row.
 * An instrument's latest row is never deleted (latest-price fallback), so a
 * contract that stopped trading keeps exactly one old row forever - counting
 * it pinned the archive to that old day and re-archived it on every run
 * without ever reaching newer days. Index probes per instrument.
 */
export async function findOldestCapturedAt(instrumentIds: string[]): Promise<Date | null> {
  if (instrumentIds.length === 0) return null;
  try {
    const rows = await prisma.$queryRaw<Array<{ oldest: Date | null }>>`
      SELECT min(x."capturedAt") AS oldest
      FROM unnest(${instrumentIds}::text[]) AS i(id)
      CROSS JOIN LATERAL (SELECT m."capturedAt" FROM "MarketSnapshot" m WHERE m."instrumentId" = i.id ORDER BY m."capturedAt" LIMIT 1) x
      WHERE EXISTS (SELECT 1 FROM "MarketSnapshot" n WHERE n."instrumentId" = i.id AND n."capturedAt" > x."capturedAt")`;
    return rows[0]?.oldest ?? null;
  } catch (error) {
    logger.error({ error }, "Failed to find the oldest snapshot");
    throw new DatabaseError("Failed to find the oldest snapshot");
  }
}

/** The instrument's last snapshot per minute in [from, to), oldest first - duplicates collapse to one row. */
export async function findMinuteRowsForArchive(instrumentId: string, from: Date, to: Date): Promise<ArchiveRow[]> {
  try {
    const rows = await prisma.$queryRaw<Array<Record<string, unknown>>>`
      SELECT * FROM (
        SELECT DISTINCT ON (date_trunc('minute', m."capturedAt"))
          m."instrumentId", i."instrumentKey", date_trunc('minute', m."capturedAt") AS "minute", m."capturedAt",
          m."ltp", m."bid", m."ask", m."bidQty", m."askQty", m."volume", m."oi", m."changeInOi",
          m."iv", m."delta", m."gamma", m."theta", m."vega", m."rho", m."underlyingPrice"
        FROM "MarketSnapshot" m LEFT JOIN "Instrument" i ON i."id" = m."instrumentId"
        WHERE m."instrumentId" = ${instrumentId} AND m."capturedAt" >= (${from}::timestamptz AT TIME ZONE 'UTC') AND m."capturedAt" < (${to}::timestamptz AT TIME ZONE 'UTC')
        ORDER BY date_trunc('minute', m."capturedAt"), m."capturedAt" DESC
      ) t ORDER BY t."minute"`;
    return rows.map((row) => ({
      instrumentId: String(row.instrumentId),
      instrumentKey: (row.instrumentKey as string | null) ?? null,
      minute: (row.minute as Date).toISOString(),
      capturedAt: (row.capturedAt as Date).toISOString(),
      ltp: Number(row.ltp),
      bid: num(row.bid),
      ask: num(row.ask),
      bidQty: num(row.bidQty),
      askQty: num(row.askQty),
      volume: num(row.volume),
      oi: num(row.oi),
      changeInOi: num(row.changeInOi),
      iv: num(row.iv),
      delta: num(row.delta),
      gamma: num(row.gamma),
      theta: num(row.theta),
      vega: num(row.vega),
      rho: num(row.rho),
      underlyingPrice: num(row.underlyingPrice),
    }));
  } catch (error) {
    logger.error({ error, instrumentId }, "Failed to read snapshots for archiving");
    throw new DatabaseError("Failed to read snapshots for archiving");
  }
}

/**
 * Removes an instrument's snapshots in [from, to) once they are archived.
 * `keepCapturedAt`: the instrument's most recent row is kept even when it is
 * old, so "latest known price" fallbacks keep working.
 */
export async function deleteRange(instrumentId: string, from: Date, to: Date, keepCapturedAt: Date | null): Promise<number> {
  try {
    const where = keepCapturedAt
      ? { instrumentId, capturedAt: { gte: from, lt: to, not: keepCapturedAt } }
      : { instrumentId, capturedAt: { gte: from, lt: to } };
    const result = await prisma.marketSnapshot.deleteMany({ where });
    return result.count;
  } catch (error) {
    logger.error({ error, instrumentId }, "Failed to delete archived snapshots");
    throw new DatabaseError("Failed to delete archived snapshots");
  }
}

export async function findLatestCapturedAt(instrumentId: string): Promise<Date | null> {
  const latest = await findLatestByInstrumentId(instrumentId);
  return latest?.capturedAt ?? null;
}

/** Oldest snapshot of any kind (including instruments' kept latest rows) - index probe per instrument. */
export async function findOldestAnyCapturedAt(instrumentIds: string[]): Promise<Date | null> {
  if (instrumentIds.length === 0) return null;
  try {
    const rows = await prisma.$queryRaw<Array<{ oldest: Date | null }>>`
      SELECT min(x."capturedAt") AS oldest
      FROM unnest(${instrumentIds}::text[]) AS i(id)
      CROSS JOIN LATERAL (SELECT m."capturedAt" FROM "MarketSnapshot" m WHERE m."instrumentId" = i.id ORDER BY m."capturedAt" LIMIT 1) x`;
    return rows[0]?.oldest ?? null;
  } catch (error) {
    logger.error({ error }, "Failed to find the oldest snapshot");
    throw new DatabaseError("Failed to find the oldest snapshot");
  }
}

/** Table plus indexes, bytes. */
export async function tableSizeBytes(): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ bytes: bigint }>>`SELECT pg_total_relation_size('"MarketSnapshot"'::regclass) AS bytes`;
  return Number(rows[0]?.bytes ?? 0);
}

/**
 * One-time compaction when the disk is too full for VACUUM FULL: keep only
 * each instrument's latest row, TRUNCATE (returns the table's disk space at
 * once, with almost no WAL - unlike deleting millions of rows), put those rows
 * back. One transaction: on any error nothing changes. Callers must have
 * archived every row first.
 */
export async function compactToLatestRows(instrumentIds: string[]): Promise<number> {
  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`CREATE TEMP TABLE snapshot_keep (LIKE "MarketSnapshot") ON COMMIT DROP`;
        await tx.$executeRaw`
          INSERT INTO snapshot_keep
          SELECT x.* FROM unnest(${instrumentIds}::text[]) AS i(id)
          CROSS JOIN LATERAL (SELECT * FROM "MarketSnapshot" m WHERE m."instrumentId" = i.id ORDER BY m."capturedAt" DESC LIMIT 1) x`;
        await tx.$executeRaw`TRUNCATE "MarketSnapshot"`;
        return await tx.$executeRaw`INSERT INTO "MarketSnapshot" SELECT * FROM snapshot_keep`;
      },
      { maxWait: 60_000, timeout: 30 * 60_000 }
    );
  } catch (error) {
    logger.error({ error }, "Snapshot compaction failed - nothing was changed");
    throw new DatabaseError("Snapshot compaction failed - nothing was changed");
  }
}
