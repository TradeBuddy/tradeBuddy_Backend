#!/usr/bin/env bash
# Find a TradeBuddy database backup from 20 Nov 2026 on this server and save it to
# ~/backups/tradebuddy_2026-11-20/. Read-only: the live database is not touched.
#
#   bash scripts/get-nov20-db.sh
#
# A 20 Nov backup can only be found if one was taken on 20 Nov; nothing can
# rebuild it from today's database.
set -euo pipefail

DEST="$HOME/backups/tradebuddy_2026-11-20"
LIST="$(mktemp)"
trap 'rm -f "$LIST"' EXIT

echo "Searching the server for database backups from 20 Nov 2026..."
# Dump files modified on 20 Nov, or with 20 Nov in their name
find / \( -path /proc -o -path /sys -o -path /dev -o -path '*/node_modules' -o -path '*/migrations' \) -prune -o \
  -type f \( -name '*.dump' -o -name '*.backup' -o -name '*.sql' -o -name '*.sql.gz' \) -size +10k \
  \( \( -newermt 2026-11-20 ! -newermt 2026-11-21 \) -o -name '*2026-11-20*' -o -name '*20261120*' -o -name '*2026_11_20*' \) \
  -print 2>/dev/null > "$LIST" || true

if [ ! -s "$LIST" ]; then
  echo
  echo "NO 20 Nov backup exists on this server."
  if [ -f .env ]; then
    echo "Database host: $(grep -E '^DATABASE_URL=' .env | sed -E 's#.*@([^:/]+).*#\1#')"
  fi
  echo "- If the host is a cloud database (RDS, DigitalOcean, Supabase, Neon...), restore"
  echo "  the 20 Nov snapshot from the provider's dashboard."
  echo "- If it is localhost, the 20 Nov state cannot be recovered."
  exit 1
fi

echo "Found:"
while IFS= read -r f; do
  printf '  %s  %s  %s\n' "$(date -r "$f" '+%Y-%m-%d %H:%M')" "$(du -h "$f" | cut -f1)" "$f"
done < "$LIST"

# Pick the latest one (closest to the end of 20 Nov)
SRC="$(while IFS= read -r f; do printf '%s\t%s\n' "$(stat -c %Y "$f")" "$f"; done < "$LIST" | sort -n | tail -1 | cut -f2-)"

umask 077
mkdir -p "$DEST"
cp -p "$SRC" "$DEST/"
SAVED="$DEST/$(basename "$SRC")"

# Check the copy is readable
case "$SAVED" in
  *.dump|*.backup) pg_restore --list "$SAVED" > /dev/null && echo "Verified: $(pg_restore --list "$SAVED" | grep -c ' TABLE DATA ') tables" ;;
  *.sql.gz)        gzip -t "$SAVED" && echo "Verified: gzip OK" ;;
  *.sql)           head -c 2000 "$SAVED" | grep -qiE 'postgres|create|insert|copy' && echo "Verified: SQL file" ;;
esac

echo
echo "20 Nov database backup saved: $SAVED"
echo "To put it back into the live database: bash scripts/server-restore.sh \"$SAVED\""
