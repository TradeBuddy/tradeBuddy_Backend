-- Every other data file under storage/ (backtest and research results, reports). Run by import_results.py.
CREATE SCHEMA IF NOT EXISTS archive;
CREATE TABLE IF NOT EXISTS archive.file (
  file_id int PRIMARY KEY, path text UNIQUE NOT NULL, folder text NOT NULL, kind text NOT NULL, bytes bigint NOT NULL, md5 text NOT NULL, modified_at timestamptz NOT NULL,
  same_as int REFERENCES archive.file(file_id),   -- an exact copy of that file: its rows are stored there, once
  cut_off boolean NOT NULL DEFAULT false,          -- the run that wrote it was stopped; everything readable is stored
  row_count bigint NOT NULL DEFAULT 0, document jsonb, content text, imported_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS archive.file_row (file_id int NOT NULL, row_no int NOT NULL, data jsonb NOT NULL);
SELECT create_hypertable('archive.file_row', by_range('file_id', 10), if_not_exists => true, create_default_indexes => false);
CREATE UNIQUE INDEX IF NOT EXISTS file_row_key ON archive.file_row (file_id, row_no);
ALTER TABLE archive.file_row SET (timescaledb.enable_columnstore, timescaledb.segmentby = 'file_id', timescaledb.orderby = 'row_no');
-- Rows by path, with copies resolved to the file that holds them.
CREATE OR REPLACE VIEW archive.file_rows AS
  SELECT f.path, f.folder, f.kind, r.row_no, r.data FROM archive.file f JOIN archive.file_row r ON r.file_id = COALESCE(f.same_as, f.file_id);
