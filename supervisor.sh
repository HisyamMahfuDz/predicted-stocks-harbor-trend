#!/usr/bin/env bash
# Supervisor for the Harbor Trend Equities live bot.
# Restarts bot.mjs whenever it exits, so a crash or a dropped connection
# never leaves a race session unattended. State (order counter, day phase)
# lives in STATE_FILE and survives restarts.
#
# Required env: PREDICTED_AGENT_FILE, RACE_COMMIT8, STATE_FILE, LOG_FILE.
set -u
cd "$(dirname "$0")"
: "${PREDICTED_AGENT_FILE:?set PREDICTED_AGENT_FILE}"
: "${RACE_COMMIT8:?set RACE_COMMIT8}"
: "${STATE_FILE:?set STATE_FILE}"
: "${LOG_FILE:?set LOG_FILE}"
echo $$ > "${LOG_FILE%.log}.supervisor.pid"
while true; do
  echo "$(date -u +%FT%TZ) supervisor starting bot commit8=$RACE_COMMIT8" >> "$LOG_FILE"
  node bot.mjs >> "$LOG_FILE" 2>&1 &
  bot_pid=$!
  echo "$bot_pid" > "${LOG_FILE%.log}.bot.pid"
  wait "$bot_pid"
  code=$?
  echo "$(date -u +%FT%TZ) bot exited code=$code; restarting in 15s" >> "$LOG_FILE"
  # Stop supervising once the race window is over (after 2026-12-30 ET).
  today_et=$(TZ=America/New_York date +%F)
  if [ "$today_et" \> "2026-12-30" ]; then
    echo "$(date -u +%FT%TZ) race over; supervisor exiting" >> "$LOG_FILE"
    exit 0
  fi
  sleep 15
done
