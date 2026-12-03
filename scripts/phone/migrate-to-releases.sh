#!/bin/sh
# One-time move from the old layout (~/aadi-agent, run by `while true; npm start`) to
# the release layout (docs/DEPLOY.md). Stage 2 only: run it by hand, step by step.
#
#   migrate-to-releases.sh prepare <sha>   create ~/aadi, copy the non-database runtime
#                                          files (checksums verified, originals kept) and
#                                          build releases/<sha>. The running Aadi is untouched.
#   migrate-to-releases.sh cutover <sha>   stop the old Aadi only on evidence that its
#                                          external writes are finished (below), reconcile
#                                          every mutable runtime file again, move the
#                                          database with the SQLite backup API (checksums
#                                          and row counts compared, any mismatch refuses),
#                                          then start the supervisor on releases/<sha> and
#                                          require readiness and STABLE_WINDOW_S of stability.
#
# The old Aadi is stopped only if its own heartbeat says it drains external writes and
# writes shutdown-report.json at shutdown. Code that cannot (7bc7704 and older: SIGTERM
# stops its polling but it never exits and cannot say whether a Gmail or Calendar write
# is in flight) is refused before anything is touched. Elapsed time is never taken as
# proof, nothing is ever killed, and the old tmux session is closed only after the stop
# is proven clean. Nothing here deletes or rewrites the old folder. Nothing rolls back
# on its own.
set -u
HERE="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
. "$HERE/settings.sh"
TOOL="$HERE/deploy-tool.cjs"
OLD="${AADI_OLD_DIR:-$HOME/aadi-agent}"
BOOT_SCRIPT="${AADI_BOOT_SCRIPT:-$HOME/.termux/boot/start-aadi.sh}"
# Written before the old Aadi is asked to stop; a later cutover requires that process's
# clean shutdown report before it accepts "not running".
OLD_STOP_RECORD="$AADI_SUP/old-aadi-stop"

say() { echo "$(now_iso) $*"; }
tool() { node "$TOOL" "$@"; }
refuse() {
  say "REFUSED: $*"
  exit 1
}

# Runtime-file inventory (docs/DEPLOY.md). The database moves only through the backup
# API; everything else is copied byte for byte and its checksum compared.
#   .env, .env.bak*, .env.phone                         configuration (secrets)
#   google-credentials.json                             OAuth client
#   google-token.json, google-token-work.json           OAuth tokens (refreshed by Aadi)
#   .aadi-heartbeat                                     liveness (rewritten by Aadi)
#   .aadi-deploy-result.json, .aadi-merge.json, .aadi-pr.json   old /build deploy results
#   aadi.db (+ -journal/-wal/-shm)                      everything else, including the
#                                                       outbox: scheduled sends, sequences,
#                                                       command sends, pending cards
runtime_files() {
  for name in .env .env.phone google-credentials.json google-token.json google-token-work.json \
    .aadi-heartbeat .aadi-deploy-result.json .aadi-merge.json .aadi-pr.json; do
    [ -f "$OLD/$name" ] && printf '%s\n' "$name"
  done
  for path in "$OLD"/.env.bak*; do
    [ -f "$path" ] && basename "$path"
  done
  return 0
}

sum() { sha256sum "$1" | cut -d' ' -f1; }

copy_verified() {
  # $1 name. Copies OLD/name to shared/name and compares checksums.
  src="$OLD/$1"
  dest="$AADI_DATA/$1"
  cp -p "$src" "$dest.migrating" || return 1
  mv "$dest.migrating" "$dest" || return 1
  chmod 600 "$dest"
  a="$(sum "$src")"
  b="$(sum "$dest")"
  if [ "$a" != "$b" ]; then
    say "checksum mismatch for $1: old $a, copy $b"
    return 1
  fi
  say "copied $1 (sha256 $a)"
}

# ---------------------------------------------------------------- old Aadi
LOOP_PID=""
OLD_FROZEN=0
OLD_SIGNALLED=""

restart_old_text() {
  printf "tmux new-session -d -s aadi 'cd %s && while true; do npm start; sleep 5; done'" "$OLD"
}

# Refuse, saying exactly what was touched and how to put it back.
refuse_old() {
  say "REFUSED: $1"
  if [ "$OLD_FROZEN" = 0 ] && [ -z "$OLD_SIGNALLED" ]; then
    say "The old Aadi was not touched and runs as before. Nothing was moved."
    exit 1
  fi
  say "Nothing was moved; the old folder is unchanged."
  if [ -n "$OLD_SIGNALLED" ]; then
    say "The old Aadi (pid $OLD_SIGNALLED) was asked to stop (SIGTERM). It is never killed."
  fi
  if [ "$OLD_FROZEN" = 1 ]; then
    say "Its restart loop (pid $LOOP_PID, tmux session aadi) is paused, so nothing restarts it."
    say "To run the old Aadi again unchanged: kill -CONT $LOOP_PID   (it starts again within 5 s once no old process runs)"
  else
    say "To run the old Aadi again unchanged: $(restart_old_text)"
  fi
  exit 1
}

# The old layout's processes (deploy-tool.cjs old-aadi).
scan_old() {
  if ! SCAN="$(tool old-aadi "$OLD" "$$" "${LOOP_PID:--}" 2>&1)"; then
    refuse_old "the old Aadi's processes cannot be listed ($SCAN)"
  fi
  SCAN_LOOP="$(printf '%s\n' "$SCAN" | sed -n 's/^loop //p')"
  SCAN_FAMILY="$(printf '%s\n' "$SCAN" | sed -n 's/^family *//p')"
  SCAN_OUTSIDE="$(printf '%s\n' "$SCAN" | sed -n 's/^outside *//p')"
  SCAN_TEXT="$(printf '%s\n' "$SCAN" | sed -n 's/^text //p')"
}

# Running: alive and not a zombie. A process that has exited is a zombie until its parent
# collects it, and a paused loop never does, so kill -0 alone would wait for ever.
running() {
  kill -0 "$1" 2>/dev/null || return 1
  _state="$(sed -n 's/^.*) \([A-Za-z]\).*$/\1/p' "/proc/$1/stat" 2>/dev/null)"
  [ "$_state" != Z ]
}

in_list() {
  # $1 word, $2 space-separated list
  case " $2 " in
    *" $1 "*) return 0 ;;
  esac
  return 1
}

pause_loop() {
  if [ -n "$LOOP_PID" ] && [ "$OLD_FROZEN" = 0 ]; then
    kill -STOP "$LOOP_PID" 2>/dev/null || refuse_old "could not pause the old restart loop (pid $LOOP_PID)"
    OLD_FROZEN=1
    say "Paused the old restart loop (pid $LOOP_PID) so nothing restarts the old Aadi"
  fi
}

# Undo only our own pause, and only while the old Aadi itself is untouched.
resume_loop_untouched() {
  if [ "$OLD_FROZEN" = 1 ] && [ -z "$OLD_SIGNALLED" ]; then
    kill -CONT "$LOOP_PID" 2>/dev/null || true
    OLD_FROZEN=0
  fi
}

# Stop the old Aadi only on evidence that its external writes are finished; refuse
# otherwise. Time only bounds how long this waits; it is never taken as proof.
quiesce_old() {
  if tmux has-session -t aadi 2>/dev/null; then
    LOOP_PID="$(tmux list-panes -t aadi -F '#{pane_pid}' 2>/dev/null | head -n 1)"
    [ -n "$LOOP_PID" ] || refuse_old "tmux session aadi has no pane process to inspect; check it by hand"
  fi
  scan_old
  if [ -n "$LOOP_PID" ] && [ "$SCAN_LOOP" != "$LOOP_PID" ]; then
    refuse_old "tmux session aadi (pid $LOOP_PID) does not run from $OLD; check it by hand"
  fi
  if [ -n "$SCAN_OUTSIDE" ]; then
    refuse_old "old Aadi processes run outside tmux session aadi, where nothing stops them restarting or shows what they are doing: $SCAN_TEXT"
  fi

  if [ -n "$SCAN_FAMILY" ]; then
    # Running. The evidence comes first, before anything is touched.
    set -- $(tool heartbeat-line "$OLD/.aadi-heartbeat" 2>/dev/null || echo "- - - - - -")
    app="${2:--}"
    if [ "${6:--}" != true ] || ! in_list "$app" "$SCAN_FAMILY"; then
      refuse_old "the old Aadi ($SCAN_TEXT) cannot show that its external writes have finished. Its heartbeat does not name a running process that drains its writes and writes a shutdown report (code before release-folder deploys, such as 7bc7704, cannot: SIGTERM stops its polling but it never exits and keeps no record of a Gmail or Calendar write in flight). Stopping it could cut such a write off with no record, so it was not stopped"
    fi
    pause_loop
    scan_old
    if ! in_list "$app" "$SCAN_FAMILY"; then
      resume_loop_untouched
      refuse_old "the old Aadi changed while it was being inspected (pid $app is gone); run cutover again"
    fi
    mkdir -p "$AADI_SUP"
    if ! { printf 'pid=%s\nloop=%s\nat=%s\n' "$app" "$LOOP_PID" "$(now_iso)" > "$OLD_STOP_RECORD.tmp" && mv "$OLD_STOP_RECORD.tmp" "$OLD_STOP_RECORD"; }; then
      resume_loop_untouched
      refuse_old "could not record the stop in $OLD_STOP_RECORD"
    fi
    say "Graceful stop of the old Aadi (pid $app): SIGTERM. It drains its writes and reports; it is never killed"
    if ! kill -TERM "$app" 2>/dev/null; then
      resume_loop_untouched
      refuse_old "could not signal the old Aadi (pid $app)"
    fi
    OLD_SIGNALLED="$app"
    limit=$((SHUTDOWN_TIMEOUT_S + EXIT_GRACE_S))
    t0="$(now_epoch)"
    while running "$app"; do
      if [ $(( $(now_epoch) - t0 )) -ge "$limit" ]; then
        refuse_old "the old Aadi (pid $app) has not exited after ${limit}s, so its writes cannot be shown finished (logs: tmux session aadi). When it has exited on its own, run cutover again"
      fi
      sleep 1
    done
    say "The old Aadi (pid $app) exited on its own"
  else
    pause_loop
    scan_old
    if [ -n "$SCAN_FAMILY" ]; then
      resume_loop_untouched
      refuse_old "the old Aadi was starting while it was being inspected ($SCAN_TEXT); run cutover again"
    fi
    app=""
    if [ -f "$OLD_STOP_RECORD" ]; then
      # An earlier cutover asked this process to stop: it must have ended cleanly.
      app="$(sed -n 's/^pid=//p' "$OLD_STOP_RECORD" | head -n 1)"
      OLD_SIGNALLED="$app"
      say "An earlier cutover asked the old Aadi (pid $app) to stop; checking how it ended"
    else
      say "The old Aadi is not running; nothing to stop"
    fi
  fi

  if [ -n "$app" ]; then
    if ! report="$(tool shutdown-report "$OLD/shutdown-report.json" "$app" 2>&1)"; then
      refuse_old "the old Aadi's shutdown was not shown clean: $report. Check Gmail Sent and the calendar, and resolve what it lists as docs/DEPLOY.md says"
    fi
    say "Clean shutdown report for pid $app: nothing in flight, nothing uncertain"
    t0="$(now_epoch)"
    scan_old
    while [ -n "$SCAN_FAMILY" ]; do
      if [ $(( $(now_epoch) - t0 )) -ge "$EXIT_GRACE_S" ]; then
        refuse_old "old processes are still running after the old Aadi exited: $SCAN_TEXT"
      fi
      sleep 1
      scan_old
    done
  fi

  # Nothing of the old Aadi runs. Every write it left unresolved blocks, as in a deploy.
  if ! found="$(tool check-writes "$REL" "$OLD/aadi.db" all 2>&1)"; then
    refuse_old "external writes in the old database are unresolved: $found. Check each one (Gmail Sent, the calendar) and resolve it by hand as docs/DEPLOY.md says; nothing resolves it automatically"
  fi
  say "No external write in flight or unresolved in the old database"

  # Quiescence is established: only now end the old loop and its tmux session. The
  # TERM stays pending while the loop is paused and ends it as soon as it resumes.
  if [ -n "$LOOP_PID" ]; then
    kill -TERM "$LOOP_PID" 2>/dev/null || true
    kill -CONT "$LOOP_PID" 2>/dev/null || true
    OLD_FROZEN=0
    t0="$(now_epoch)"
    while running "$LOOP_PID"; do
      if [ $(( $(now_epoch) - t0 )) -ge "$EXIT_GRACE_S" ]; then
        refuse_old "the old restart loop (pid $LOOP_PID) did not end after SIGTERM; check tmux session aadi by hand"
      fi
      sleep 1
    done
  fi
  tmux kill-session -t aadi 2>/dev/null || true
  LOOP_PID=""
  scan_old
  if [ -n "$SCAN_FAMILY" ] || [ -n "$SCAN_OUTSIDE" ]; then
    refuse_old "old processes appeared after the old loop ended: $SCAN_TEXT"
  fi
  say "The old Aadi is stopped and its writes are accounted for. To restart it unchanged at any point before the start below:"
  say "  $(restart_old_text)"
}

# ---------------------------------------------------------------- new Aadi
fail_migration() {
  printf 'migration failed at %s: %s\n' "$(now_iso)" "$1" > "$AADI_SUP/hold"
  tool state-set "$AADI_DEPLOY_STATE" failed reason="$1" \
    recovery="The supervisor is held (nothing restarts). Logs: $AADI_LOGS. The old folder $OLD is unchanged but its database is now older than $AADI_DATA/aadi.db."
  say "FAILED: $1. The supervisor is held (nothing restarts). Logs: $AADI_LOGS/aadi.log and supervisor.log."
  say "The old folder is unchanged, but anything Aadi did since the start above is only in $AADI_DATA/aadi.db."
  exit 1
}

# The same readiness as a deploy: heartbeat with this sha from the supervisor's PID,
# one completed getUpdates, heartbeat advancing. Sets READY_PID.
await_ready() {
  t0="$(now_epoch)"
  first=""
  first_pid=""
  READY_PID=""
  while [ $(( $(now_epoch) - t0 )) -lt "$READY_TIMEOUT_S" ]; do
    if [ -f "$AADI_SUP/stopped" ]; then
      fail_migration "the supervisor stopped: $(cat "$AADI_SUP/stopped")"
    fi
    set -- $(tool heartbeat-line "$AADI_DATA/.aadi-heartbeat" 2>/dev/null || echo "- - - - - -")
    pid="$(aadi_running_pid || true)"
    if [ -n "$pid" ] && [ "$2" = "$pid" ] && [ "$1" = "$SHA" ] && [ "$3" != "-" ] && [ "$3" -ge 1 ] 2>/dev/null; then
      if [ -z "$first" ] || [ "$first_pid" != "$pid" ]; then
        first="$4"
        first_pid="$pid"
      elif [ "$4" != "$first" ]; then
        READY_PID="$pid"
        return 0
      fi
    fi
    sleep "$POLL_S"
  done
  fail_migration "not ready within ${READY_TIMEOUT_S}s"
}

# Then the same PID must stay up for STABLE_WINDOW_S (120 s by default), as in a deploy.
await_stable() {
  t0="$(now_epoch)"
  while [ $(( $(now_epoch) - t0 )) -lt "$STABLE_WINDOW_S" ]; do
    if [ -f "$AADI_SUP/stopped" ]; then
      fail_migration "the supervisor stopped: $(cat "$AADI_SUP/stopped")"
    fi
    pid="$(aadi_running_pid || true)"
    if [ "$pid" != "$READY_PID" ]; then
      fail_migration "pid $READY_PID did not stay up for ${STABLE_WINDOW_S}s (now: ${pid:-not running})"
    fi
    sleep "$POLL_S"
  done
}

preflight() {
  for cmd in git flock node npm tmux sha256sum tar sed; do
    command -v "$cmd" >/dev/null 2>&1 || refuse "$cmd is not installed (pkg install $cmd)"
  done
  [ -d "$OLD" ] || refuse "the old folder $OLD does not exist"
  [ -f "$OLD/aadi.db" ] || refuse "no database at $OLD/aadi.db"
}

MODE="${1:-}"
SHA="${2:-}"
case "$SHA" in
  *[!0-9a-f]*|"") refuse "usage: migrate-to-releases.sh prepare|cutover <full 40-character sha>" ;;
esac
[ "${#SHA}" -eq 40 ] || refuse "usage: migrate-to-releases.sh prepare|cutover <full 40-character sha>"
REL="$AADI_RELEASES/$SHA"

case "$MODE" in
  prepare)
    preflight
    [ -d "$AADI_REPO" ] || refuse "$AADI_REPO does not exist: push the commit from the Mac first (npm run deploy -- --push-only $SHA)"
    mkdir -p "$AADI_DATA" "$AADI_RELEASES" "$AADI_LOGS" "$AADI_BACKUPS" "$AADI_SUP"
    chmod 700 "$AADI_DATA"
    say "Copying non-database runtime files from $OLD (originals kept)"
    for name in $(runtime_files); do
      copy_verified "$name" || refuse "could not copy $name"
    done
    say "Building releases/$SHA (the running Aadi is untouched)"
    sh "$HERE/deploy.sh" --build-only "$SHA" || refuse "the build failed"
    say "Prepared. When ready: sh $HERE/migrate-to-releases.sh cutover $SHA"
    ;;

  cutover)
    preflight
    [ -f "$REL/.aadi-release-built" ] && [ -f "$REL/dist/index.js" ] || refuse "releases/$SHA is not built; run prepare first"
    [ ! -e "$AADI_CURRENT" ] || refuse "$AADI_CURRENT already exists: this phone is already on the release layout"
    [ ! -e "$AADI_DATA/aadi.db" ] || refuse "$AADI_DATA/aadi.db already exists; it is never overwritten"
    if [ ! -f "$BOOT_SCRIPT" ] || ! grep -q "scripts/phone/supervise.sh" "$BOOT_SCRIPT"; then
      refuse "the boot script $BOOT_SCRIPT does not start the supervisor yet, so a reboot would start the old folder again. Install the release-aware one first (Mac: npm run phone:install-boot)"
    fi
    exec 8>>"$AADI_DEPLOY_LOCK"
    flock -n 8 || refuse "a deploy holds $AADI_DEPLOY_LOCK"

    quiesce_old

    # Reconcile every mutable runtime file again, now that nothing writes them.
    say "Reconciling runtime files (tokens, heartbeat, configuration)"
    for name in $(runtime_files); do
      copy_verified "$name" || refuse "$name differs between $OLD and $AADI_DATA after copying; nothing was started. The old Aadi can be restarted unchanged (command above)"
    done

    # The database: SQLite backup API only, then integrity and row counts.
    say "Moving the database with the SQLite backup API"
    if ! out="$(tool copy-db "$REL" "$OLD/aadi.db" "$AADI_DATA/aadi.db" 2>&1)"; then
      rm -f "$AADI_DATA/aadi.db"
      refuse "the database copy did not match ($out); nothing was started. The old Aadi can be restarted unchanged (command above)"
    fi
    say "Database copied: $out"
    old_sum="$(sum "$OLD/aadi.db")"
    printf 'Moved to %s at %s. The live database is %s/aadi.db; this folder is kept unchanged as a fallback (aadi.db sha256 %s).\n' \
      "$AADI_HOME" "$(now_iso)" "$AADI_DATA" "$old_sum" > "$OLD/MOVED-TO-RELEASE-LAYOUT.txt"

    # Start from the new layout.
    ln -sfn "releases/$SHA" "$AADI_HOME/.current.tmp" && mv -T "$AADI_HOME/.current.tmp" "$AADI_CURRENT"
    tool state-new "$AADI_DEPLOY_STATE" migration "$SHA"
    tool state-set "$AADI_DEPLOY_STATE" switched release="$REL"
    rm -f "$AADI_SUP/hold" "$AADI_SUP/stopped"
    tmux new-session -d -s aadi "(termux-wake-lock || true); sh $AADI_CURRENT/scripts/phone/supervise.sh"
    tool state-set "$AADI_DEPLOY_STATE" starting
    say "Supervisor started in tmux session aadi; waiting up to ${READY_TIMEOUT_S}s for readiness"
    await_ready
    tool state-set "$AADI_DEPLOY_STATE" ready pid="$READY_PID"
    say "Ready: pid $READY_PID runs $SHA. Waiting ${STABLE_WINDOW_S}s for stability"
    await_stable
    sh "$REL/scripts/write-version.sh" "$REL" "$SHA" || true
    tool state-set "$AADI_DEPLOY_STATE" stable
    say "Migrated: Aadi $SHA runs from $AADI_CURRENT (pid $READY_PID, stable for ${STABLE_WINDOW_S}s) with data in $AADI_DATA."
    exit 0
    ;;

  *)
    refuse "usage: migrate-to-releases.sh prepare|cutover <full 40-character sha>"
    ;;
esac
