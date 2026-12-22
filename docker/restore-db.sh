#!/usr/bin/env bash
# Restores a dump (from dump-db.sh) into the `db` container, the TimescaleDB way:
# timescaledb_pre_restore() -> pg_restore -> timescaledb_post_restore().
#   ./restore-db.sh backups/<name>.dump
# Refuses to run into a database that already has tables unless FORCE=1 (then it is dropped and recreated).
set -euo pipefail
cd "$(dirname "$0")"
DUMP=${1:?usage: ./restore-db.sh backups/<name>.dump}
[ -f "$DUMP" ] || { echo "No such file: $DUMP"; exit 1; }
case "$(cd "$(dirname "$DUMP")" && pwd)" in "$(pwd)/backups") ;; *) echo "Put the dump in docker/backups/ (mounted at /backups)"; exit 1;; esac
FILE=/backups/$(basename "$DUMP")
set -a; . ./.env; set +a
U=${POSTGRES_USER:-tradebuddy}; D=${POSTGRES_DB:-tradebuddy}

docker compose up -d db
echo "Waiting for the database..."
until [ "$(docker compose ps db --format '{{.Health}}')" = "healthy" ]; do sleep 2; done
docker compose stop backend >/dev/null 2>&1 || true

psql() { docker compose exec -T db psql -v ON_ERROR_STOP=1 -U "$U" "$@"; }
TABLES=$(psql -d "$D" -At -c "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")
if [ "$TABLES" != "0" ]; then
  [ "${FORCE:-0}" = "1" ] || { echo "Database $D already has $TABLES tables. Re-run with FORCE=1 to drop and replace it."; exit 1; }
  psql -d postgres -c "DROP DATABASE \"$D\" WITH (FORCE)" -c "CREATE DATABASE \"$D\""
fi

psql -d "$D" -c "CREATE EXTENSION IF NOT EXISTS timescaledb" -c "SELECT timescaledb_pre_restore()"
echo "Restoring $FILE (single job, as TimescaleDB requires; can take 20-60 min)..."
# Errors such as "extension already exists" are expected; real problems show in the counts checked below.
docker compose exec -T db pg_restore -U "$U" -d "$D" --no-owner --no-privileges "$FILE" 2> "backups/restore-$(date +%H%M).log" || true
psql -d "$D" -c "SELECT timescaledb_post_restore()"
# Compression / retention policies saved by dump-db.sh (the job table itself can't be restored under a new owner).
JOBS=${DUMP%.dump}.jobs.sql
if [ -f "$JOBS" ]; then
  docker compose exec -T db psql -v ON_ERROR_STOP=1 -U "$U" -d "$D" -q < "$JOBS" && echo "Policies restored from $JOBS"
else
  echo "WARNING: no $JOBS - add compression policies by hand (see the source's timescaledb_information.jobs)"
fi
# Database-level settings are not part of a dump.
psql -d "$D" -c "ALTER DATABASE \"$D\" SET timescaledb.max_tuples_decompressed_per_dml_transaction = 0"
psql -d "$D" -c "CREATE EXTENSION IF NOT EXISTS pg_stat_statements"
psql -d "$D" -c "ANALYZE"
psql -d "$D" -c "SELECT hypertable_name, num_chunks, pg_size_pretty(hypertable_size(format('%I.%I', hypertable_schema, hypertable_name)::regclass)) AS size FROM timescaledb_information.hypertables ORDER BY 1" \
     -c "SELECT (SELECT count(*) FROM \"User\") AS users, (SELECT count(*) FROM \"Instrument\") AS instruments, (SELECT approximate_row_count('\"Candle\"')) AS candles_approx, (SELECT count(*) FROM _prisma_migrations) AS migrations"
# bgw_job ("role ... does not exist") is the policy table replayed above.
grep -iE "error" backups/restore-*.log | grep -viE "already exists|bgw_job" | tail -10 || true
echo "Done. Start everything: docker compose up -d"
