-- Run on an EMPTY "Candle" / "MarketSnapshot" (after the pre-data restore, before the data). TimescaleDB only -
-- this is deliberately not a Prisma migration: `prisma migrate deploy` must keep working on plain PostgreSQL.
-- Columns are identical to schema.prisma; only the primary key on "id" is left out, because every unique key of a
-- hypertable must contain its time column.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "Candle") OR EXISTS (SELECT 1 FROM "MarketSnapshot") THEN
    RAISE EXCEPTION 'tables are not empty - run this only on a fresh TimescaleDB copy';
  END IF;
END $$;

-- Before 2022 only day/week/month candles exist: yearly chunks. From 2022 (1-minute data): 30-day chunks.
SELECT create_hypertable('"Candle"', by_range('timestamp', INTERVAL '365 days'), create_default_indexes => false);
INSERT INTO "Candle" (id, "instrumentId", interval, timestamp, open, high, low, close, "updatedAt")
  SELECT 'chunk-seed-' || y, 'x', 'seed', make_timestamp(y, 6, 30, 0, 0, 0), 0, 0, 0, 0, now() FROM generate_series(2000, 2021) y;
DELETE FROM "Candle" WHERE interval = 'seed';
SELECT set_chunk_time_interval('"Candle"', INTERVAL '30 days');

SELECT create_hypertable('"MarketSnapshot"', by_range('capturedAt', INTERVAL '1 day'), create_default_indexes => false);
