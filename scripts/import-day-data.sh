#!/usr/bin/env bash
# Put rows exported by scripts/export-day-data.sh back into the database.
# Only ADDS rows: rows that already exist (same id / unique key) are skipped,
# nothing is updated or deleted. All tables go in one transaction (all or nothing).
#
#   bash scripts/import-day-data.sh /root/backups/tradebuddy_data_2026-11-20_to_2026-11-21
#
# It first does a dry run (shows what would be added, then rolls back) and asks
# before importing for real.
set -euo pipefail

SRC="${1:?Usage: import-day-data.sh <export folder>}"
SRC="$(cd "$SRC" && pwd)"
ls "$SRC"/*.csv > /dev/null 2>&1 || { echo "ERROR: no .csv files in $SRC"; exit 1; }
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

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

# --- order tables so parents (e.g. User) are inserted before children (e.g. UserSubscription)
ORDER="$( {
  psql -X -At -v ON_ERROR_STOP=1 -c "
    SELECT p.relname || ' ' || c.relname FROM pg_constraint k
    JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class p ON p.oid = k.confrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE k.contype = 'f' AND n.nspname = '$SCHEMA'"
  for f in "$SRC"/*.csv; do t="$(basename "$f" .csv)"; echo "$t $t"; done
} | tsort 2>/dev/null )"

SQL="$(mktemp)"
trap 'rm -f "$SQL"' EXIT

build_sql() {   # $1 = COMMIT or ROLLBACK
  echo "BEGIN;"
  local i=0 t f cols
  for t in $ORDER; do
    f="$SRC/$t.csv"
    [ -f "$f" ] || continue
    i=$((i + 1))
    # CSV header -> quoted column list ("id","createdAt",...)
    cols="$(head -1 "$f" | tr -d '\r' | sed 's/"//g; s/,/","/g; s/^/"/; s/$/"/')"
    echo "CREATE TEMP TABLE _imp_$i (LIKE \"$SCHEMA\".\"$t\" INCLUDING DEFAULTS) ON COMMIT DROP;"
    echo "\\copy _imp_$i ($cols) FROM '$f' WITH CSV HEADER"
    echo "WITH ins AS (INSERT INTO \"$SCHEMA\".\"$t\" ($cols) SELECT $cols FROM _imp_$i ON CONFLICT DO NOTHING RETURNING 1)"
    echo "  SELECT '$t', (SELECT count(*) FROM _imp_$i), count(*) FROM ins;"
  done
  echo "$1;"
}

report() {
  local total=0 tbl infile added
  while IFS='|' read -r tbl infile added; do
    [ -n "$tbl" ] || continue
    printf '  %-28s %8s in file  %8s added  %8s already there\n' "$tbl" "$infile" "$added" "$((infile - added))"
    total=$((total + added))
  done
  echo "  Total rows added: $total"
}

echo "Database '$PGDATABASE' on $PGHOST, data from $SRC"
echo
echo "DRY RUN (nothing is saved):"
build_sql ROLLBACK > "$SQL"
psql -X -q -At -v ON_ERROR_STOP=1 -f "$SQL" | report

echo
read -r -p "Type 'import' to add these rows for real: " answer
[ "$answer" = "import" ] || { echo "Cancelled. Database unchanged."; exit 0; }

build_sql COMMIT > "$SQL"
psql -X -q -At -v ON_ERROR_STOP=1 -f "$SQL" | report
echo "Import done."
