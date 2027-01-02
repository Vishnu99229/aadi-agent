# Aadi release layout, deploy settings and the helpers the deploy and the migration
# share. Sourced by supervise.sh, deploy.sh and migrate-to-releases.sh. Every value can be
# changed without a code change: set it in $AADI_HOME/settings.env (sourced first) or in
# the environment.
#
#   ~/aadi/shared/           AADI_DATA_DIR: .env, Google files, aadi.db, heartbeat, logs,
#                            backups/, supervisor/ and every other runtime file
#   ~/aadi/releases/<sha>/   one immutable build per commit (no runtime files)
#   ~/aadi/current           -> releases/<sha> (what the supervisor starts)
#   ~/aadi/previous          -> releases/<sha> (what current pointed to before the last switch)
#   ~/aadi/repo.git          bare repository the Mac pushes exact commits to
#   ~/aadi/deploy.lock       exclusive deploy lock (flock)
#   ~/aadi/deploy-state.json the last deploy's durable stage record

AADI_HOME="${AADI_HOME:-$HOME/aadi}"
if [ -f "$AADI_HOME/settings.env" ]; then
  # shellcheck disable=SC1091
  . "$AADI_HOME/settings.env"
fi

# Graceful stop: ordinary work is capped here; a write in flight is always waited for.
: "${SHUTDOWN_TIMEOUT_S:=30}"
# After the cap, how long the deploy waits for the process to exit when it reports no
# write in flight. It never kills Aadi; past this it stops and reports.
: "${EXIT_GRACE_S:=90}"
# Readiness: heartbeat with the new sha, one completed getUpdates, heartbeat advancing.
: "${READY_TIMEOUT_S:=300}"
# Then the same PID must stay up this long.
: "${STABLE_WINDOW_S:=120}"
# The supervisor stops after this many crashes inside the window.
: "${CRASH_LIMIT:=5}"
: "${CRASH_WINDOW_S:=300}"
# Releases kept on disk (current, previous and one being built are always kept).
: "${KEEP_RELEASES:=3}"
# Free space a deploy needs on ~/aadi beyond twice the database (its backup and the
# release check's copy): room for a build. Checked before the build and before the stop.
: "${MIN_FREE_MB:=1024}"
# Supervisor pacing.
: "${RESTART_DELAY_S:=5}"
: "${POLL_S:=2}"

AADI_DATA="$AADI_HOME/shared"
AADI_RELEASES="$AADI_HOME/releases"
AADI_CURRENT="$AADI_HOME/current"
AADI_PREVIOUS="$AADI_HOME/previous"
AADI_REPO="$AADI_HOME/repo.git"
AADI_DEPLOY_LOCK="$AADI_HOME/deploy.lock"
AADI_DEPLOY_STATE="$AADI_HOME/deploy-state.json"
AADI_SUP="$AADI_DATA/supervisor"
AADI_LOGS="$AADI_DATA/logs"
AADI_BACKUPS="$AADI_DATA/backups"

export AADI_HOME SHUTDOWN_TIMEOUT_S EXIT_GRACE_S READY_TIMEOUT_S STABLE_WINDOW_S \
  CRASH_LIMIT CRASH_WINDOW_S KEEP_RELEASES MIN_FREE_MB RESTART_DELAY_S POLL_S

now_epoch() { date +%s; }
now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# Is this PID a live Aadi app (node .../dist/index.js)? Guards against PID reuse.
aadi_app_alive() {
  _pid="$1"
  [ -n "$_pid" ] || return 1
  kill -0 "$_pid" 2>/dev/null || return 1
  if [ -r "/proc/$_pid/cmdline" ]; then
    tr '\000' ' ' < "/proc/$_pid/cmdline" | grep -q "dist/index.js" || return 1
  fi
  return 0
}

# The PID the supervisor recorded for the running app, if that app is alive.
aadi_running_pid() {
  [ -f "$AADI_SUP/app.pid" ] || return 1
  _pid="$(sed -n 's/^pid=//p' "$AADI_SUP/app.pid" | head -n 1)"
  aadi_app_alive "$_pid" || return 1
  printf '%s\n' "$_pid"
}

# ---------------------------------------------------------------- shared by deploy.sh and
# migrate-to-releases.sh. Each defines say and fail before calling these, and sets SHA.

# A minimal environment for npm and the release check: no .env values, no AADI_DATA_DIR,
# no credential paths. Only what npm and Termux need to run at all.
clean_env() {
  env -i \
    HOME="$HOME" PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" LANG="${LANG:-C.UTF-8}" \
    ${PREFIX:+PREFIX="$PREFIX"} ${LD_PRELOAD:+LD_PRELOAD="$LD_PRELOAD"} \
    ${ANDROID_ROOT:+ANDROID_ROOT="$ANDROID_ROOT"} ${ANDROID_DATA:+ANDROID_DATA="$ANDROID_DATA"} \
    "$@"
}

# Free space on ~/aadi: the database twice (its backup or move, and the release check's
# copy) plus MIN_FREE_MB for a build.
ensure_space() {
  # $1 the database file
  _db_kb=0
  if [ -f "$1" ]; then
    _db_kb=$(( $(wc -c < "$1") / 1024 + 1 ))
  fi
  _need=$(( _db_kb * 2 + MIN_FREE_MB * 1024 ))
  _free="$(df -Pk "$AADI_HOME" 2>/dev/null | awk 'NR == 2 { print $4 }')"
  case "$_free" in
    ""|*[!0-9]*) fail "could not read the free space on $AADI_HOME (df -Pk)" ;;
  esac
  if [ "$_free" -lt "$_need" ]; then
    fail "not enough free space on $AADI_HOME: $((_free / 1024)) MB free, $((_need / 1024)) MB needed (MIN_FREE_MB=$MIN_FREE_MB plus the database twice)"
  fi
}

supervisor_alive() {
  [ -f "$AADI_SUP/supervisor.pid" ] || return 1
  [ ! -f "$AADI_SUP/stopped" ] || return 1
  kill -0 "$(cat "$AADI_SUP/supervisor.pid")" 2>/dev/null
}

# Starts the supervisor in tmux session aadi when it is not running (a pause, its crash
# limit, a reboot before the boot script). None of the caller's locks reach it.
start_supervisor() {
  # $1 release dir whose supervise.sh to run. Sets WHY on failure.
  supervisor_alive && return 0
  if tmux has-session -t aadi 2>/dev/null; then
    WHY="the supervisor is not running, but tmux session aadi exists; close it (npm run phone:pause), then run this again"
    return 1
  fi
  say "The supervisor is not running; starting it in tmux session aadi"
  if ! tmux new-session -d -s aadi "(termux-wake-lock || true); sh '$1/scripts/phone/supervise.sh'" 6>&- 7>&- 8>&- 9>&-; then
    WHY="could not start the supervisor in tmux session aadi"
    return 1
  fi
  _t0="$(now_epoch)"
  while ! supervisor_alive; do
    if [ $(( $(now_epoch) - _t0 )) -ge 30 ]; then
      WHY="the supervisor did not start within 30s (see $AADI_LOGS/supervisor.log)"
      return 1
    fi
    sleep 1
  done
}

# Historical uncertainty is checked, not blocked on: the release about to run opens a
# copy of the database with its own migrations and shows that it keeps every unresolved
# external write and will not run any again (src/release_check.ts). The writes are
# reported; only a release that would repeat one, or cannot open the copy, fails.
check_release() {
  # $1 release dir, $2 database to copy (never the live file in use). Sets UNRESOLVED.
  if [ ! -f "$1/dist/release_check.js" ]; then
    fail "release $(basename "$1") has no dist/release_check.js, so it cannot show that it will not repeat an unresolved write"
  fi
  mkdir -p "$AADI_BACKUPS"
  _copy="$AADI_BACKUPS/.release-check-$$.db"
  rm -f "$_copy" "$_copy-journal"
  if ! cp "$2" "$_copy"; then
    rm -f "$_copy"
    fail "could not copy the database for the release check"
  fi
  _out="$(clean_env AADI_DB_PATH="$_copy" AADI_PROFILE_FILE="$AADI_DATA/profile.json" node "$1/dist/release_check.js" 2>&1)"
  _status=$?
  rm -f "$_copy" "$_copy-journal"
  case "$_status" in
    0) ;;
    3) fail "release $(basename "$1") would run an unresolved external write again: $_out" ;;
    *) fail "release $(basename "$1") could not open a copy of this database (exit $_status): $_out" ;;
  esac
  UNRESOLVED="$(printf '%s\n' "$_out" | sed -n 's/^{"unresolved":\([0-9][0-9]*\).*/\1/p' | head -n 1)"
  if [ "${UNRESOLVED:-0}" = 0 ]; then
    say "Release check: no unresolved external write"
  else
    say "Release check: $UNRESOLVED unresolved external write(s), kept in the database and refused by this release (never retried): $_out"
  fi
}

# Whose Aadi this is stands in profile.json in the data folder (src/profile.ts). A release that
# reads it must be able to before the running Aadi is stopped. Older releases don't read one.
check_profile() {
  # $1 release dir
  [ -f "$1/dist/profile.js" ] || return 0
  if ! _out="$(clean_env AADI_PROFILE_FILE="$AADI_DATA/profile.json" node "$1/dist/profile.js" 2>&1)"; then
    fail "release $(basename "$1") can't use $AADI_DATA/profile.json: $(printf '%s\n' "$_out" | sed -n 's/^Error: //p' | head -n 1)"
  fi
  say "Profile: $AADI_DATA/profile.json is there and complete"
}

# Readiness within READY_TIMEOUT_S: the heartbeat names exactly $SHA and the supervisor's
# PID, counts a completed getUpdates, and advances. Sets READY_PID.
await_ready() {
  _t0="$(now_epoch)"
  _first_count=""
  _first_pid=""
  READY_PID=""
  _last=""
  while [ $(( $(now_epoch) - _t0 )) -lt "$READY_TIMEOUT_S" ]; do
    if [ -f "$AADI_SUP/stopped" ]; then
      fail "the supervisor stopped: $(cat "$AADI_SUP/stopped")"
    fi
    _pid="$(aadi_running_pid || true)"
    set -- $(node "$HERE/deploy-tool.cjs" heartbeat-line "$AADI_DATA/.aadi-heartbeat" 2>/dev/null || echo "- - - -")
    _last="pid=${_pid:-none} heartbeat sha=$1 pid=$2 getUpdates=$3 at=$4"
    if [ -n "$_pid" ] && [ "$2" = "$_pid" ] && [ "$1" = "$SHA" ] && [ "$3" != "-" ] && [ "$3" -ge 1 ] 2>/dev/null; then
      if [ -z "$_first_count" ] || [ "$_first_pid" != "$_pid" ]; then
        _first_count="$3"
        _first_pid="$_pid"
      elif [ "$3" -gt "$_first_count" ]; then
        READY_PID="$_pid"
        say "Ready: pid $_pid runs $1, getUpdates completed $3, poll count advancing ($_first_count -> $3)"
        return 0
      fi
    fi
    sleep "$POLL_S"
  done
  fail "not ready within ${READY_TIMEOUT_S}s (last seen: $_last)"
}

# Then the same PID must stay up for STABLE_WINDOW_S.
await_stable() {
  _t0="$(now_epoch)"
  while [ $(( $(now_epoch) - _t0 )) -lt "$STABLE_WINDOW_S" ]; do
    if [ -f "$AADI_SUP/stopped" ]; then
      fail "the supervisor stopped: $(cat "$AADI_SUP/stopped")"
    fi
    _pid="$(aadi_running_pid || true)"
    if [ "$_pid" != "$READY_PID" ]; then
      fail "pid $READY_PID did not stay up for ${STABLE_WINDOW_S}s (now: ${_pid:-not running})"
    fi
    sleep "$POLL_S"
  done
  say "Stable: pid $READY_PID stayed up for ${STABLE_WINDOW_S}s"
}
