#!/bin/sh
# Aadi supervisor. Runs in tmux (session "aadi"): starts
#   node ~/aadi/current/dist/index.js
# with AADI_DATA_DIR=~/aadi/shared and starts it again when it exits.
#
# - One supervisor only: an exclusive lock on shared/supervisor/supervisor.lock.
# - One Aadi only: before every start it checks the recorded PID is gone, so it never
#   starts a second instance or one while the old one is still shutting down.
# - Hold: while shared/supervisor/hold exists (a release that failed to start, until the
#   owner decides) it starts nothing.
# - A deploy holds shared/supervisor/stop.lock from before it stops Aadi until after the
#   switch. Meanwhile nothing starts, and an exit is intentional, never a crash. The
#   lock goes with the deploy's process, so an interrupted deploy never leaves Aadi held:
#   current, unchanged unless the switch happened, starts again.
# - Each start happens while this supervisor itself holds stop.lock, so a deploy that
#   takes it either sees that start's app.pid or keeps it from happening.
# - After CRASH_LIMIT crashes within CRASH_WINDOW_S it stops and says why
#   (shared/supervisor/stopped and logs/supervisor.log).
# - It never sends SIGKILL. On SIGTERM/SIGHUP/SIGINT it passes SIGTERM to Aadi and waits
#   for Aadi's graceful shutdown to finish.
set -u
HERE="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
. "$HERE/settings.sh"

mkdir -p "$AADI_SUP" "$AADI_LOGS"
SUP_LOG="$AADI_LOGS/supervisor.log"
APP_LOG="$AADI_LOGS/aadi.log"

log() {
  echo "$(now_iso) supervisor[$$]: $*" | tee -a "$SUP_LOG"
}

deploy_holds_stop_lock() {
  ! ( exec 7>>"$AADI_SUP/stop.lock"; flock -n 7 ) 2>/dev/null
}

exec 9>>"$AADI_SUP/supervisor.lock"
if ! flock -n 9; then
  echo "$(now_iso) supervisor[$$]: another supervisor holds $AADI_SUP/supervisor.lock; not starting a second one." | tee -a "$SUP_LOG" >&2
  exit 3
fi
echo "$$" > "$AADI_SUP/supervisor.pid"
rm -f "$AADI_SUP/stopped"

app_pid=""
stopping=0
on_signal() {
  stopping=1
  if [ -n "$app_pid" ] && kill -0 "$app_pid" 2>/dev/null; then
    log "signal received; asking Aadi (pid $app_pid) to shut down gracefully"
    kill -TERM "$app_pid" 2>/dev/null || true
  fi
}
trap on_signal HUP INT TERM

crashes=""
held_logged=0
deploy_logged=0
log "started (home $AADI_HOME, crash limit $CRASH_LIMIT in ${CRASH_WINDOW_S}s)"

while [ "$stopping" = 0 ]; do
  if [ -f "$AADI_SUP/hold" ]; then
    if [ "$held_logged" = 0 ]; then
      log "held: $(head -n 1 "$AADI_SUP/hold" 2>/dev/null); starting nothing"
      held_logged=1
    fi
    sleep "$POLL_S"
    continue
  fi
  if [ "$held_logged" = 1 ]; then
    log "hold released"
    held_logged=0
  fi
  if existing="$(aadi_running_pid)"; then
    log "Aadi pid $existing is still running (or still shutting down); not starting another"
    sleep "$POLL_S"
    continue
  fi
  if [ ! -f "$AADI_CURRENT/dist/index.js" ]; then
    log "no release to start: $AADI_CURRENT/dist/index.js is missing"
    sleep "$POLL_S"
    continue
  fi
  exec 7>>"$AADI_SUP/stop.lock"
  if ! flock -n 7; then
    exec 7>&-
    if [ "$deploy_logged" = 0 ]; then
      log "a deploy holds stop.lock; starting nothing until it releases it"
      deploy_logged=1
    fi
    sleep "$POLL_S"
    continue
  fi
  deploy_logged=0

  release="$(cd "$AADI_CURRENT" && pwd -P)"
  started="$(now_epoch)"
  (
    # Aadi must not inherit the supervisor's locks.
    exec 9>&- 7>&-
    cd "$AADI_DATA" || exit 1
    AADI_SUPERVISED_HEALTH=1 AADI_DATA_DIR="$AADI_DATA" exec node "$release/dist/index.js" >>"$APP_LOG" 2>&1 </dev/null
  ) &
  app_pid=$!
  printf 'pid=%s\nrelease=%s\nstarted=%s\n' "$app_pid" "$release" "$started" > "$AADI_SUP/app.pid"
  flock -u 7
  exec 7>&-
  log "started Aadi pid $app_pid from $release"

  watchdog=""
  if [ -f "$release/scripts/phone/watch-health.cjs" ]; then
    node "$release/scripts/phone/watch-health.cjs" "$AADI_DATA" "$app_pid" 9>&- >>"$SUP_LOG" 2>&1 &
    watchdog=$!
  fi
  status=0
  while :; do
    wait "$app_pid"
    status=$?
    if ! kill -0 "$app_pid" 2>/dev/null; then
      break
    fi
  done

  if [ -n "$watchdog" ]; then kill -TERM "$watchdog" 2>/dev/null || true; wait "$watchdog" 2>/dev/null || true; fi
  intentional=""
  if deploy_holds_stop_lock; then
    intentional="a deploy stopped it"
  elif [ -f "$AADI_SUP/hold" ]; then
    intentional="held"
  elif [ "$stopping" = 1 ]; then
    intentional="supervisor stopping"
  fi
  if grep -q "^pid=$app_pid\$" "$AADI_SUP/app.pid" 2>/dev/null; then
    rm -f "$AADI_SUP/app.pid"
  fi
  app_pid=""

  if [ -n "$intentional" ]; then
    log "Aadi exited with status $status (intentional: $intentional); not a crash"
    continue
  fi

  now="$(now_epoch)"
  kept=""
  count=0
  for at in $crashes "$now"; do
    if [ $((now - at)) -lt "$CRASH_WINDOW_S" ]; then
      kept="$kept $at"
      count=$((count + 1))
    fi
  done
  crashes="$kept"
  log "Aadi exited with status $status after $((now - started))s: crash $count of $CRASH_LIMIT in ${CRASH_WINDOW_S}s"
  if [ "$count" -ge "$CRASH_LIMIT" ]; then
    reason="stopped: $count crashes within ${CRASH_WINDOW_S}s (last exit status $status, release $release). Fix the cause, then start the supervisor again."
    printf '%s\n' "$reason" > "$AADI_SUP/stopped"
    log "$reason"
    exit 2
  fi
  sleep "$RESTART_DELAY_S"
done

log "stopping"
exit 0
