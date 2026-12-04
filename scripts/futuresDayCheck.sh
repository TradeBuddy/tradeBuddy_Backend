#!/usr/bin/env bash
# Futures Radar forward day check (research only - nothing live changes).
#   1. download the day's Upstox candles (futures near + next month, spot, VIX, sector peers)
#   2. run the V4 research replay on the full local history (same engine, M4 hybrid, CS-1)
#   3. score the day's radar opportunities against the frozen best rules -> PDF + CSV in research/day-checks/
#
# Run after 15:35 IST on a trading day, with Upstox logged in in the app that day:
#   bash scripts/futuresDayCheck.sh              (today)
#   DATE=2026-12-02 bash scripts/futuresDayCheck.sh
set -euo pipefail
cd "$(dirname "$0")/.."
DATE="${DATE:-$(TZ=Asia/Kolkata date +%F)}"
FROM="${FROM:-2026-12-02}"   # forward period starts the day after the rules were frozen (override only for dry runs)
OUT="research/day-checks/Futures_Day_Check_${DATE}.pdf"
mkdir -p research/day-checks

echo "== 1/3 Upstox data for ${DATE}"
DATE="$DATE" npx tsx scripts/upstoxDayUpdate.ts

echo "== 2/3 research replay (about 6 minutes)"
before="$(ls -td storage/futures-v4/*/ 2>/dev/null | head -1 || true)"
npx tsx scripts/futuresV4Research.ts > /dev/null
D4="$(ls -td storage/futures-v4/*/ | head -1)"
if [ "$D4" = "$before" ]; then echo "replay did not produce a new run directory" >&2; exit 1; fi

echo "== 3/3 scoring against the best rules"
python3 research/futures/day_check.py "$D4" "$FROM" "$DATE" "$OUT"
echo "Report: $OUT"
[ "$(uname)" = "Darwin" ] && open "$OUT" || true
