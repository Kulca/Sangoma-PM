#!/usr/bin/env bash
# Start the sandbox settlement services (matching engine + Amoy batcher).
#
#   bash services/start.sh
#
# Logs: /home/team/shared/build-logs/matching-engine.log and batcher.log
# The engine listens on SME_PORT (default 8085 — port 8080 is the platform API
# on this box). The batcher settles fills onto SangomaSettlement on Amoy.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOGDIR="${LOGDIR:-/home/team/shared/build-logs}"
SME_PORT="${SME_PORT:-8085}"
mkdir -p "$LOGDIR"

if [ ! -d "$HERE/node_modules/ethers" ]; then
  echo "installing service dependencies..."
  (cd "$HERE" && npm install --ignore-scripts --no-audit --no-fund) || exit 1
fi

pkill -f "matching-engine/engine.ts" 2>/dev/null
pkill -f "batcher/batcher.ts" 2>/dev/null
sleep 1

cd "$HERE"
SME_PORT="$SME_PORT" setsid nohup node matching-engine/engine.ts >> "$LOGDIR/matching-engine.log" 2>&1 < /dev/null &
sleep 1
setsid nohup node batcher/batcher.ts >> "$LOGDIR/batcher.log" 2>&1 < /dev/null &
sleep 2
echo "engine  : ws://127.0.0.1:$SME_PORT  (log $LOGDIR/matching-engine.log)"
echo "batcher : (log $LOGDIR/batcher.log)"
tail -n 3 "$LOGDIR/matching-engine.log" "$LOGDIR/batcher.log" 2>/dev/null
