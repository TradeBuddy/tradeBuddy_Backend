#!/usr/bin/env bash
# Re-run the V7 backtest + research + report on ALL futures data in the local database (research only; nothing tuned).
# Run after the day's Upstox data is downloaded (scripts/upstoxDayUpdate.ts, done by the daily check).
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p storage/futures-v7/runs
PROFILES=INTRADAY,SWING npx tsx scripts/futuresV7Backtest.ts > storage/futures-v7/run-is.log 2>&1 &
P1=$!
PROFILES=POSITIONAL npx tsx scripts/futuresV7Backtest.ts > storage/futures-v7/run-p.log 2>&1 &
P2=$!
wait $P1 $P2
A=$(grep -h "^written" storage/futures-v7/run-is.log | awk '{print $2}')
B=$(grep -h "^written" storage/futures-v7/run-p.log | awk '{print $2}')
OUT="storage/futures-v7/merged-$(TZ=Asia/Kolkata date +%F)"
python3 research/futures/merge_runs.py "$OUT" "$A" "$B"
python3 research/futures/v7/v7_research.py "$OUT" | grep -E "^BUY splits|^CAP BUY|^SWING paired" || true
python3 research/futures/v7/v7_report.py
echo "V7 refreshed on all data -> research/Futures_Radar_V7_Report.pdf"
