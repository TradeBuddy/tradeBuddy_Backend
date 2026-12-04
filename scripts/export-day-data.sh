#!/usr/bin/env bash
# READ-ONLY export of the rows recorded in a date window (default: all of 20 Nov 2026, IST).
# Nothing is deleted or changed in the database.
#
#   bash scripts/export-day-data.sh                          # 20 Nov 00:00 -> 21 Nov 00:00 IST
#   bash scripts/export-day-data.sh 2026-11-20 2026-11-22    # 20 Nov + 21 Nov
#
# Output: ~/backups/tradebuddy_data_<from>_to_<to>/<Table>.csv + summary.txt
# Each table is filtered on its first existing column of:
#   createdAt, capturedAt, testedAt, openedAt, connectedAt, updatedAt
set -euo pipefail

FROM="${1:-2026-11-20}"
TO="${2:-2026-11-21}"
TZ_NAME="${TZ_NAME:-Asia/Kolkata}"
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="${BACKUP_ROOT:-$HOME/backups}/tradebuddy_data_${FROM}_to_${TO}"

# --- connection: parse DATABASE_URL by hand (Prisma URLs can have an unencoded "@" in
# the password and Prisma-only params like connection_limit that psql rejects)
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
SCHEMA="$(printf '%s' "$query" | tr '&' '\n' | sed -n 's/^schema=//p' | tail -1)"; SCHEMA="${SCHEMA:-public}"

command -v psql >/dev/null || { echo "ERROR: psql not found. Install: sudo apt install postgresql-client"; exit 1; }
q() { psql -X -q -At -v ON_ERROR_STOP=1 -c "$1"; }

umask 077
mkdir -p "$DEST"
echo "Exporting rows from $FROM to $TO ($TZ_NAME) of database '$PGDATABASE' -> $DEST"
echo

# Window bounds as timestamptz; Prisma stores DateTime as UTC "timestamp without time zone"
START_TZ="(TIMESTAMP '$FROM 00:00:00' AT TIME ZONE '$TZ_NAME')"
END_TZ="(TIMESTAMP '$TO 00:00:00' AT TIME ZONE '$TZ_NAME')"

TABLES="$(q "
  SELECT t.table_name, coalesce(c.column_name::text, ''), coalesce(c.data_type::text, '')
  FROM information_schema.tables t
  LEFT JOIN LATERAL (
    SELECT column_name, data_type FROM information_schema.columns c
    WHERE c.table_schema = t.table_schema AND c.table_name = t.table_name
      AND c.column_name IN ('createdAt','capturedAt','testedAt','openedAt','connectedAt','updatedAt')
    ORDER BY array_position(ARRAY['createdAt','capturedAt','testedAt','openedAt','connectedAt','updatedAt'], c.column_name::text)
    LIMIT 1) c ON true
  WHERE t.table_schema = '$SCHEMA' AND t.table_type = 'BASE TABLE' AND t.table_name <> '_prisma_migrations'
  ORDER BY 1")"

TOTAL=0
{
  echo "TradeBuddy data export: $FROM 00:00 -> $TO 00:00 ($TZ_NAME), database '$PGDATABASE'"
  echo "Exported at: $(date '+%Y-%m-%d %H:%M:%S %Z')"
  echo
} > "$DEST/summary.txt"

while IFS='|' read -r table col dtype; do
  [ -n "$table" ] || continue
  if [ -z "$col" ]; then
    printf '  %-28s skipped (no date column)\n' "$table" | tee -a "$DEST/summary.txt"
    continue
  fi
  case "$dtype" in
    "timestamp without time zone") lo="($START_TZ AT TIME ZONE 'UTC')"; hi="($END_TZ AT TIME ZONE 'UTC')" ;;
    "date")                        lo="DATE '$FROM'"; hi="DATE '$TO'" ;;
    *)                             lo="$START_TZ"; hi="$END_TZ" ;;
  esac
  where="\"$col\" >= $lo AND \"$col\" < $hi"
  n="$(q "SELECT count(*) FROM \"$SCHEMA\".\"$table\" WHERE $where")"
  if [ "$n" -gt 0 ]; then
    psql -X -q -v ON_ERROR_STOP=1 -c "\\copy (SELECT * FROM \"$SCHEMA\".\"$table\" WHERE $where ORDER BY \"$col\") TO '$DEST/$table.csv' WITH CSV HEADER"
  fi
  TOTAL=$((TOTAL + n))
  printf '  %-28s %8s rows  (by %s)\n' "$table" "$n" "$col" | tee -a "$DEST/summary.txt"
done <<< "$TABLES"

echo | tee -a "$DEST/summary.txt"
echo "Total rows exported: $TOTAL" | tee -a "$DEST/summary.txt"
echo "Saved in: $DEST"
