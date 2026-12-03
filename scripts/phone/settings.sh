# Aadi release layout and deploy settings. Sourced by supervise.sh, deploy.sh and
# migrate-to-releases.sh. Every value can be changed without a code change: set it in
# $AADI_HOME/settings.env (sourced first) or in the environment.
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
  CRASH_LIMIT CRASH_WINDOW_S KEEP_RELEASES RESTART_DELAY_S POLL_S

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
