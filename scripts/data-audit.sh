#!/usr/bin/env bash
# READ-ONLY audit of what market history TradeBuddy holds (futures engine plan, Phase 0).
# Answers: how much candle / snapshot / OI / prediction history exists, per type and interval, so the
# backtests and model training in later phases know what they can honestly be trained and tested on.
# Runs only SELECT queries and du/ls - nothing in the database or on disk is changed.
#
#   bash scripts/data-audit.sh                 # prints the report and saves it to reports/
#   AUDIT_OUT=/root/backups bash scripts/data-audit.sh
set -uo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${AUDIT_OUT:-$PROJECT_DIR/reports}"
OUT="$OUT_DIR/data-audit-$(date +%Y-%m-%d_%H-%M-%S).txt"

# --- connection: parse DATABASE_URL by hand (Prisma URLs can have an unencoded "@" in the password
# and Prisma-only params like connection_limit that psql rejects)
url="${DATABASE_URL:-}"
if [ -z "$url" ] && [ -f "$PROJECT_DIR/.env" ]; then
  url="$(grep -E '^DATABASE_URL=' "$PROJECT_DIR/.env" | tail -1 | cut -d= -f2- | sed -E "s/^[\"']//; s/[\"']\$//")"
fi
[ -n "$url" ] || { echo "ERROR: DATABASE_URL not set (env or .env)"; exit 1; }
decode() { printf '%b' "$(printf '%s' "$1" | sed 's/%\([0-9A-Fa-f][0-9A-Fa-f]\)/\\x\1/g')"; }
rest="${url#*://}"
query=""; case "$rest" in *\?*) query="${rest#*\?}"; rest="${rest%%\?*}" ;; esac
creds=""; case "$rest" in *@*) creds="${rest%@*}"; rest="${rest##*@}" ;; esac
hostport="${rest%%/*}"
export PGHOST="${hostport%%:*}"
export PGPORT="5432"; case "$hostport" in *:*) PGPORT="${hostport##*:}" ;; esac
export PGDATABASE; PGDATABASE="$(decode "${rest#*/}")"
export PGUSER PGPASSWORD; PGUSER="$(decode "${creds%%:*}")"; PGPASSWORD="$(decode "${creds#*:}")"
sslmode="$(printf '%s' "$query" | tr '&' '\n' | sed -n 's/^sslmode=//p' | tail -1)"
[ -n "$sslmode" ] && export PGSSLMODE="$sslmode"
# Read-only at the session level too: any write would be refused by PostgreSQL.
export PGOPTIONS="-c default_transaction_read_only=on"

command -v psql >/dev/null || { echo "ERROR: psql not found. Install: sudo apt install postgresql-client"; exit 1; }

section() { printf '\n=== %s ===\n' "$1"; }
sql() { psql -X -q -P pager=off -P footer=off -v ON_ERROR_STOP=1 -c "$1" 2>&1 || echo "(query failed - table may not exist on this database)"; }
envdir() { local v; v="$(grep -E "^$1=" "$PROJECT_DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d "\"'")"; echo "${v:-$2}"; }

mkdir -p "$OUT_DIR"
{
echo "TradeBuddy data audit - $(date '+%Y-%m-%d %H:%M:%S %Z') - database '$PGDATABASE' on $PGHOST"
echo "Commit: $(git -C "$PROJECT_DIR" log -1 --format='%h %ci' 2>/dev/null || echo unknown)"

section "Database size"
sql "SELECT pg_size_pretty(pg_database_size(current_database())) AS database_size"
sql "SELECT relname AS table, pg_size_pretty(pg_total_relation_size(relid)) AS size, n_live_tup AS approx_rows
     FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 15"

section "Instruments by type"
sql "SELECT \"instrumentType\" AS type, count(*) FILTER (WHERE \"isActive\") AS active, count(*) FILTER (WHERE NOT \"isActive\") AS inactive,
            count(DISTINCT \"underlyingSymbol\") AS underlyings
     FROM \"Instrument\" GROUP BY 1 ORDER BY 1"

section "Futures contracts (active) per underlying"
sql "SELECT count(*) AS underlyings_with_futures, min(nearest)::date AS nearest_expiry,
            max(farthest)::date AS farthest_expiry, round(avg(n), 2) AS avg_contracts_per_underlying
     FROM (SELECT \"underlyingSymbol\", count(*) AS n, min(expiry) AS nearest, max(expiry) AS farthest
           FROM \"Instrument\" WHERE \"instrumentType\" = 'FUTURE' AND \"isActive\" GROUP BY 1) t"
sql "SELECT expiry::date, count(*) AS contracts FROM \"Instrument\"
     WHERE \"instrumentType\" = 'FUTURE' GROUP BY 1 ORDER BY 1"

section "Candles by instrument type and interval"
sql "SELECT i.\"instrumentType\" AS type, c.interval, count(*) AS rows, count(DISTINCT c.\"instrumentId\") AS instruments,
            min(c.timestamp)::date AS first, max(c.timestamp)::date AS last,
            count(*) FILTER (WHERE c.\"openInterest\" IS NOT NULL AND c.\"openInterest\" > 0) AS rows_with_oi
     FROM \"Candle\" c JOIN \"Instrument\" i ON i.id = c.\"instrumentId\" GROUP BY 1, 2 ORDER BY 1, 2"

section "Candle history depth per instrument (days between first and last bar)"
sql "SELECT interval, count(*) AS instruments,
            percentile_disc(0.1) WITHIN GROUP (ORDER BY span) AS p10_days,
            percentile_disc(0.5) WITHIN GROUP (ORDER BY span) AS median_days,
            max(span) AS max_days
     FROM (SELECT c.interval, c.\"instrumentId\", (max(c.timestamp)::date - min(c.timestamp)::date) AS span
           FROM \"Candle\" c GROUP BY 1, 2) t GROUP BY 1 ORDER BY 1"

section "Market snapshots (live quotes persisted every ~15s)"
sql "SELECT i.\"instrumentType\" AS type, count(*) AS rows, min(s.\"capturedAt\")::date AS first, max(s.\"capturedAt\")::date AS last,
            count(DISTINCT s.\"capturedAt\"::date) AS days, count(*) FILTER (WHERE s.oi IS NOT NULL) AS rows_with_oi
     FROM \"MarketSnapshot\" s JOIN \"Instrument\" i ON i.id = s.\"instrumentId\" GROUP BY 1 ORDER BY 1"

section "Option daily quotes (end-of-day option chains)"
sql "SELECT count(*) AS rows, count(DISTINCT date) AS days, count(DISTINCT \"underlyingSymbol\") AS underlyings,
            min(date)::date AS first, max(date)::date AS last FROM \"OptionDailyQuote\""

section "Predictions (OpportunitySnapshot) and their settled outcomes"
sql "SELECT \"outcomeStatus\" AS outcome, count(*) AS rows, min(\"generatedAt\")::date AS first, max(\"generatedAt\")::date AS last,
            count(*) FILTER (WHERE \"predictedProbabilityUp\" IS NOT NULL) AS with_probability,
            count(*) FILTER (WHERE \"spotAtSettlement\" IS NOT NULL) AS with_settlement_spot
     FROM \"OpportunitySnapshot\" GROUP BY 1 ORDER BY 1"
sql "SELECT strategy, count(*) AS rows, count(*) FILTER (WHERE \"outcomeStatus\" <> 'PENDING') AS settled
     FROM \"OpportunitySnapshot\" GROUP BY 1 ORDER BY 2 DESC LIMIT 25"
sql "SELECT count(*) AS prediction_change_log_rows, min(\"createdAt\")::date AS first, max(\"createdAt\")::date AS last FROM \"PredictionChangeLog\""

section "Tracked (paper / user) trades"
sql "SELECT status, count(*) AS trades, count(*) FILTER (WHERE \"realizedPnl\" IS NOT NULL) AS with_realized_pnl,
            min(\"openedAt\")::date AS first, max(\"openedAt\")::date AS last FROM \"TrackedTrade\" GROUP BY 1 ORDER BY 1"

section "Strategy verdicts and feature validations"
sql "SELECT verdict, count(*) AS rows, max(\"testedAt\") AS last_run FROM \"StrategyVerdict\" GROUP BY 1 ORDER BY 1"
sql "SELECT feature, verdict, count(*) AS runs, max(\"createdAt\")::date AS last FROM \"FeatureValidation\" GROUP BY 1, 2 ORDER BY 1, 2"

section "Radar alerts"
sql "SELECT count(*) AS rows, min(\"createdAt\")::date AS first, max(\"createdAt\")::date AS last FROM \"RadarAlert\""

section "File archives on disk"
for pair in "TICK_RECORDING_DIR:storage/ticks" "SNAPSHOT_ARCHIVE_DIR:storage/snapshot-archive" \
            "OPTION_HISTORY_DIR:storage/option-history" "LOG_ARCHIVE_DIR:storage/log-archive" "EOD_REPORT_DIR:storage/reports"; do
  dir="$(envdir "${pair%%:*}" "${pair#*:}")"
  case "$dir" in /*) ;; *) dir="$PROJECT_DIR/$dir" ;; esac
  if [ -d "$dir" ]; then
    files=$(find "$dir" -type f | wc -l | tr -d ' ')
    oldest=$(find "$dir" -type f -printf '%f\n' 2>/dev/null | sort | head -1)
    newest=$(find "$dir" -type f -printf '%f\n' 2>/dev/null | sort | tail -1)
    printf '  %-22s %8s  %6s files  first: %s  last: %s\n' "${pair%%:*}" "$(du -sh "$dir" | cut -f1)" "$files" "${oldest:-?}" "${newest:-?}"
  else
    printf '  %-22s (missing: %s)\n' "${pair%%:*}" "$dir"
  fi
done
} | tee "$OUT"

echo
echo "Saved: $OUT"
