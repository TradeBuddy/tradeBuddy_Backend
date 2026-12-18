#!/bin/bash
# Loads a pg_dump (custom format) of a plain PostgreSQL tradeBuddy database into a NEW TimescaleDB database.
#   scripts/timescale/load.sh <dump file> <new database name>
# Never touches an existing database: it stops if the name is already taken. Server: local TimescaleDB, port 5433.
set -euo pipefail
DUMP=$1; DB=$2; HERE=$(cd "$(dirname "$0")" && pwd); BIN=/opt/homebrew/opt/postgresql@18/bin; PORT=5433
sql() { "$BIN/psql" -p $PORT -d "$DB" -v ON_ERROR_STOP=1 -qAt "$@"; }
restore() { "$BIN/pg_restore" --no-owner --exit-on-error -p $PORT -d "$DB" "$@"; }

"$BIN/createdb" -p $PORT -T template0 -E UTF8 "$DB"
sql -c 'CREATE EXTENSION timescaledb' -c 'CREATE EXTENSION pg_stat_statements' 2>/dev/null
# 0 = no limit: the storage guard and the snapshot archive delete whole months from compressed chunks.
sql -c "ALTER DATABASE \"$DB\" SET timescaledb.max_tuples_decompressed_per_dml_transaction = 0"
restore --section=pre-data "$DUMP"
sql -f "$HERE/1-hypertables.sql" >/dev/null 2>&1
[ "$(sql -c 'SELECT count(*) FROM timescaledb_information.hypertables')" = 2 ] || { echo "hypertables missing"; exit 1; }
restore --section=data "$DUMP"
# Unique keys of a hypertable must contain the time column, so the two "id" primary keys are left out. The descending
# snapshot index also serves ascending reads. Foreign keys are added below (pg_restore's ALTER TABLE ONLY is rejected).
TOC=$(mktemp)
"$BIN/pg_restore" -l "$DUMP" | grep -vE 'public (Candle Candle_pkey|MarketSnapshot MarketSnapshot_pkey|Candle Candle_instrumentId_fkey|MarketSnapshot MarketSnapshot_instrumentId_fkey) |MarketSnapshot_instrumentId_capturedAt_idx ' > "$TOC"
restore --section=post-data -L "$TOC" "$DUMP"
for t in Candle MarketSnapshot; do
  sql -c "ALTER TABLE \"$t\" ADD CONSTRAINT \"${t}_instrumentId_fkey\" FOREIGN KEY (\"instrumentId\") REFERENCES \"Instrument\"(id) ON UPDATE CASCADE ON DELETE CASCADE"
done
sql -c 'ANALYZE'
echo "loaded $DB: $(sql -c 'SELECT count(*) FROM "Candle"') candles, $(sql -c 'SELECT count(*) FROM "MarketSnapshot"') snapshots"
