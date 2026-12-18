-- Market history that lived only in files under storage/. Its own schema: the app's tables and Prisma never touch it.
CREATE SCHEMA IF NOT EXISTS archive;
CREATE TABLE IF NOT EXISTS archive.import_log (file text PRIMARY KEY, bytes bigint NOT NULL, rows_read bigint NOT NULL, rows_added bigint NOT NULL, imported_at timestamptz NOT NULL DEFAULT now());

-- storage/snapshot-archive: the last snapshot of each minute per instrument.
CREATE TABLE IF NOT EXISTS archive.snapshot_1m (minute timestamptz NOT NULL, instrument_key text NOT NULL, instrument_id text, captured_at timestamptz,
  ltp float8, bid float8, ask float8, bid_qty bigint, ask_qty bigint, volume bigint, oi bigint, change_in_oi bigint,
  iv float8, delta float8, gamma float8, theta float8, vega float8, rho float8, underlying_price float8);
-- storage/ticks: every recorded tick of the indices and stocks.
CREATE TABLE IF NOT EXISTS archive.tick (ts timestamptz NOT NULL, instrument_key text NOT NULL, ltp float8, bid float8, ask float8, bid_qty bigint, ask_qty bigint, volume bigint, oi bigint, iv float8);
-- storage/nse-fo-bhavcopy: NSE's end-of-day file, every F&O contract.
CREATE TABLE IF NOT EXISTS archive.nse_fo_daily (trade_date date NOT NULL, symbol text NOT NULL, instrument_type text NOT NULL, expiry date NOT NULL, strike float8 NOT NULL, option_type text NOT NULL, contract text,
  open float8, high float8, low float8, close float8, last float8, prev_close float8, underlying float8, settle float8, oi bigint, change_in_oi bigint, volume bigint, turnover float8, trades bigint, lot_size int);
-- storage/momentum-v2/options.json: NIFTY / SENSEX option quotes several times a minute.
CREATE TABLE IF NOT EXISTS archive.option_quote (ts timestamptz NOT NULL, instrument_id text NOT NULL, symbol text, strike float8, option_type text, expiry date,
  bid float8, ask float8, ltp float8, iv float8, delta float8, oi bigint, volume bigint);
-- storage/upstox-sector-peers: 1-minute candles of stocks the app does not track.
CREATE TABLE IF NOT EXISTS archive.peer_candle_1m (ts timestamptz NOT NULL, symbol text NOT NULL, instrument_key text, open float8, high float8, low float8, close float8, volume bigint, oi bigint);

SELECT create_hypertable('archive.snapshot_1m', by_range('minute', INTERVAL '7 days'), if_not_exists => true, create_default_indexes => false);
SELECT create_hypertable('archive.tick', by_range('ts', INTERVAL '7 days'), if_not_exists => true, create_default_indexes => false);
SELECT create_hypertable('archive.nse_fo_daily', by_range('trade_date', INTERVAL '30 days'), if_not_exists => true, create_default_indexes => false);
SELECT create_hypertable('archive.option_quote', by_range('ts', INTERVAL '7 days'), if_not_exists => true, create_default_indexes => false);
SELECT create_hypertable('archive.peer_candle_1m', by_range('ts', INTERVAL '30 days'), if_not_exists => true, create_default_indexes => false);

-- One row per key: a day can be split over several files, and a file can be imported again. Ticks have no natural key.
CREATE UNIQUE INDEX IF NOT EXISTS snapshot_1m_key ON archive.snapshot_1m (instrument_key, minute);
CREATE INDEX IF NOT EXISTS tick_key ON archive.tick (instrument_key, ts);
CREATE UNIQUE INDEX IF NOT EXISTS nse_fo_daily_key ON archive.nse_fo_daily (symbol, instrument_type, expiry, strike, option_type, trade_date);
CREATE UNIQUE INDEX IF NOT EXISTS option_quote_key ON archive.option_quote (instrument_id, ts);
CREATE UNIQUE INDEX IF NOT EXISTS peer_candle_1m_key ON archive.peer_candle_1m (symbol, ts);

ALTER TABLE archive.snapshot_1m SET (timescaledb.enable_columnstore, timescaledb.segmentby = 'instrument_key', timescaledb.orderby = 'minute');
ALTER TABLE archive.tick SET (timescaledb.enable_columnstore, timescaledb.segmentby = 'instrument_key', timescaledb.orderby = 'ts');
ALTER TABLE archive.nse_fo_daily SET (timescaledb.enable_columnstore, timescaledb.segmentby = 'symbol', timescaledb.orderby = 'instrument_type, expiry, strike, option_type, trade_date');
ALTER TABLE archive.option_quote SET (timescaledb.enable_columnstore, timescaledb.segmentby = 'instrument_id', timescaledb.orderby = 'ts');
ALTER TABLE archive.peer_candle_1m SET (timescaledb.enable_columnstore, timescaledb.segmentby = 'symbol', timescaledb.orderby = 'ts');
