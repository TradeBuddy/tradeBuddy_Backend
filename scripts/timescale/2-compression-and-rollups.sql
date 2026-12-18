-- Run after load.sh (the app may already be running; best outside market hours). Each statement commits on its own (do not wrap in a transaction).
ALTER TABLE "Candle" SET (timescaledb.enable_columnstore, timescaledb.segmentby = '"instrumentId", interval', timescaledb.orderby = 'timestamp');
ALTER TABLE "MarketSnapshot" SET (timescaledb.enable_columnstore, timescaledb.segmentby = '"instrumentId"', timescaledb.orderby = '"capturedAt"');

-- 5m / 15m / 1h candles built from the 1-minute rows. NSE opens 09:15 IST = 03:45 UTC, so hourly buckets start at :45 UTC.
CREATE MATERIALIZED VIEW candle_5m WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
  SELECT "instrumentId", time_bucket(INTERVAL '5 minutes', timestamp) AS bucket, first(open, timestamp) AS open, max(high) AS high, min(low) AS low,
         last(close, timestamp) AS close, sum(volume) AS volume, last("openInterest", timestamp) AS "openInterest", count(*) AS minutes
  FROM "Candle" WHERE interval = '1minute' GROUP BY 1, 2 WITH NO DATA;
CREATE MATERIALIZED VIEW candle_15m WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
  SELECT "instrumentId", time_bucket(INTERVAL '15 minutes', timestamp) AS bucket, first(open, timestamp) AS open, max(high) AS high, min(low) AS low,
         last(close, timestamp) AS close, sum(volume) AS volume, last("openInterest", timestamp) AS "openInterest", count(*) AS minutes
  FROM "Candle" WHERE interval = '1minute' GROUP BY 1, 2 WITH NO DATA;
CREATE MATERIALIZED VIEW candle_1h WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
  SELECT "instrumentId", time_bucket(INTERVAL '1 hour', timestamp, "offset" => INTERVAL '45 minutes') AS bucket, first(open, timestamp) AS open, max(high) AS high,
         min(low) AS low, last(close, timestamp) AS close, sum(volume) AS volume, last("openInterest", timestamp) AS "openInterest", count(*) AS minutes
  FROM "Candle" WHERE interval = '1minute' GROUP BY 1, 2 WITH NO DATA;
CALL refresh_continuous_aggregate('candle_5m', NULL, NULL);
CALL refresh_continuous_aggregate('candle_15m', NULL, NULL);
CALL refresh_continuous_aggregate('candle_1h', NULL, NULL);
SELECT add_continuous_aggregate_policy('candle_5m', start_offset => INTERVAL '7 days', end_offset => INTERVAL '10 minutes', schedule_interval => INTERVAL '5 minutes');
SELECT add_continuous_aggregate_policy('candle_15m', start_offset => INTERVAL '7 days', end_offset => INTERVAL '30 minutes', schedule_interval => INTERVAL '15 minutes');
SELECT add_continuous_aggregate_policy('candle_1h', start_offset => INTERVAL '7 days', end_offset => INTERVAL '2 hours', schedule_interval => INTERVAL '1 hour');

-- Compress what is no longer being written. No automatic deletion is set up: nothing is ever dropped by itself.
SELECT format('CALL convert_to_columnstore(%L, if_not_columnstore => true)', c) FROM show_chunks('"Candle"', older_than => INTERVAL '45 days') c \gexec
SELECT format('CALL convert_to_columnstore(%L, if_not_columnstore => true)', c) FROM show_chunks('"MarketSnapshot"', older_than => INTERVAL '3 days') c \gexec
CALL add_columnstore_policy('"Candle"', after => INTERVAL '45 days');
CALL add_columnstore_policy('"MarketSnapshot"', after => INTERVAL '3 days');
