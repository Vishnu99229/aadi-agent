#!/bin/sh
# Aadi phone deploy (docs/DEPLOY.md). Usage:
#   deploy.sh <sha>               deploy one exact commit already pushed to ~/aadi/repo.git;
#                                 after any failure or interruption, run it again
#   deploy.sh --status            the last deploy's state, the supervisor and the heartbeat
#   deploy.sh --resume            release the hold a failed start left (starts current)
#   deploy.sh --rollback [--yes]  owner-authorized: start the previous release
#   deploy.sh --prune             remove old releases (keeps current, previous, in-progress)
#   deploy.sh --build-only <sha>  build releases/<sha> only (the migration uses this)
#   deploy.sh --follow <log> [sha] print a running deploy's log until it finishes
#
# Order: lock -> release from repo.git -> dependencies -> build (no runtime data, no .env)
# -> schema and disk checks -> graceful stop -> backup -> release check -> switch -> start
# -> ready -> stable -> prune -> VERSION. Each stage is written durably to deploy-state.json.
# Until the switch a failure changes nothing: Aadi keeps, or starts again, the release it
# ran. After the switch a failure holds the supervisor and says how to recover. Nothing
# rolls back on its own, and nothing ever kills Aadi.
set -u
HERE="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
. "$HERE/settings.sh"
TOOL="$HERE/deploy-tool.cjs"
STATE="$AADI_DEPLOY_STATE"

say() { echo "$(now_iso) $*"; }
tool() { node "$TOOL" "$@"; }

usage() {
  sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
  exit 64
}

lock_is_free() {
  ( exec 7>>"$AADI_DEPLOY_LOCK"; flock -n 7 ) 2>/dev/null
}

take_lock() {
  mkdir -p "$AADI_HOME"
  # The migration holds the lock for its whole run and builds through this script: its
  # direct child may go on under that lock, and only while the lock is really held.
  if [ "${AADI_LOCK_OWNER:-}" = "$PPID" ] && ! lock_is_free; then
    return 0
  fi
  exec 8>>"$AADI_DEPLOY_LOCK"
  if ! flock -n 8; then
    say "Refused: another deploy holds $AADI_DEPLOY_LOCK. Nothing was changed."
    say "Its state:"
    tool state-print "$STATE"
    exit 3
  fi
}

# While this deploy holds supervisor/stop.lock the supervisor starts nothing. It is
# released after the switch, or when this deploy exits for any reason, so an
# interrupted deploy never leaves Aadi held.
hold_starts() {
  exec 6>>"$AADI_SUP/stop.lock"
  flock -w 30 6 || fail "could not take $AADI_SUP/stop.lock within 30s"
}

release_starts() {
  flock -u 6
  exec 6>&-
}

link_sha() {
  _t="$(readlink "$1" 2>/dev/null || true)"
  [ -n "$_t" ] && basename "$_t"
}

release_dir() { printf '%s/%s\n' "$AADI_RELEASES" "$1"; }

valid_sha() {
  case "$1" in
    *[!0-9a-f]*|"") return 1 ;;
  esac
  [ "${#1}" -eq 40 ]
}

print_status() {
  echo "Deploy state ($STATE):"
  tool state-print "$STATE" | sed 's/^/  /'
  if lock_is_free; then
    echo "Deploy lock: free (no deploy running)"
  else
    echo "Deploy lock: HELD (a deploy is running)"
  fi
  echo "Releases: current=$(link_sha "$AADI_CURRENT" || echo none) previous=$(link_sha "$AADI_PREVIOUS" || echo none)"
  if [ -f "$AADI_SUP/stopped" ]; then
    echo "Supervisor: STOPPED: $(cat "$AADI_SUP/stopped")"
  elif ! supervisor_alive; then
    echo "Supervisor: not running (the next deploy, --resume or --rollback starts it)"
  elif [ -f "$AADI_SUP/hold" ]; then
    echo "Supervisor: held: $(head -n 1 "$AADI_SUP/hold")"
  else
    echo "Supervisor: running, not held"
  fi
  if pid="$(aadi_running_pid)"; then
    echo "Aadi: running, pid $pid"
  else
    echo "Aadi: not running"
  fi
  if [ -f "$AADI_DATA/.aadi-heartbeat" ]; then
    set -- $(tool heartbeat-line "$AADI_DATA/.aadi-heartbeat")
    echo "Heartbeat: sha=$1 pid=$2 getUpdates=$3 at=$4"
  else
    echo "Heartbeat: none"
  fi
}

# Before the switch nothing has changed: the supervisor runs current as it was. After
# it, current is a release that did not prove itself: held, and the owner decides.
PHASE=running
fail() {
  if [ "$BUILD_ONLY" = 1 ]; then
    say "FAILED (build only, nothing else touched): $1"
    exit 1
  fi
  case "$PHASE" in
    running)
      text="Aadi was not stopped and still runs ${CURRENT_SHA:-the current release} unchanged.\\nRetry: $RETRY_CMD"
      ;;
    stopped)
      if [ -f "$AADI_SUP/hold" ]; then
        text="Nothing was switched. The supervisor stays held from before ($(head -n 1 "$AADI_SUP/hold")).\\nRetry: $RETRY_CMD"
      else
        text="Nothing was switched. The supervisor starts ${CURRENT_SHA:-the current release} again, unchanged, as soon as its last process has exited (it is never killed).\\nRetry: $RETRY_CMD"
      fi
      ;;
    *)
      printf '%s %s failed at %s: %s\n' "$KIND" "$SHA" "$(now_iso)" "$1" > "$AADI_SUP/hold"
      text="current points to $SHA and the supervisor is held, so nothing restarts it.\\nKeep $SHA: npm run deploy -- --resume\\nGo back (owner-authorized): npm run deploy -- --rollback --yes\\nRetry: $RETRY_CMD"
      ;;
  esac
  tool state-set "$STATE" failed reason="$1" recovery="$text"
  say "FAILED: $1"
  say "Recovery:"
  printf '%b\n' "$text" | sed 's/^/  /'
  exit 1
}

# ---------------------------------------------------------------- build
build_release() {
  # $1 sha. Leaves releases/<sha> built, or fails.
  _sha="$1"
  _rel="$(release_dir "$_sha")"
  if [ -f "$_rel/.aadi-release-built" ]; then
    say "Release $_sha is already built; reusing it unchanged."
    return 0
  fi
  if ! git --git-dir="$AADI_REPO" cat-file -e "$_sha^{commit}" 2>/dev/null; then
    fail "commit $_sha is not in $AADI_REPO (push it from the Mac first)"
  fi
  _build="$AADI_RELEASES/.build-$_sha-$$"
  mkdir -p "$_build"
  say "Creating $_build from repo.git (git archive)"
  if ! git --git-dir="$AADI_REPO" archive --format=tar -o "$_build.tar" "$_sha"; then
    rm -rf "$_build" "$_build.tar"
    fail "git archive of $_sha failed"
  fi
  if ! tar -xf "$_build.tar" -C "$_build"; then
    rm -rf "$_build" "$_build.tar"
    fail "unpacking $_sha failed"
  fi
  rm -f "$_build.tar"
  printf '%s\n' "$_sha" > "$_build/RELEASE_SHA"

  # Dependencies: reuse only on an exact match, by copying; never touch the running release.
  _lock="$(sha256sum "$_build/package-lock.json" | cut -d' ' -f1)"
  _want="lock=$_lock node=$(node -v) platform=$(node -p 'process.platform + "-" + process.arch')"
  _cur="$(cd "$AADI_CURRENT" 2>/dev/null && pwd -P || true)"
  if [ -n "$_cur" ] && [ -d "$_cur/node_modules" ] && [ -f "$_cur/.aadi-deps" ] && [ "$(cat "$_cur/.aadi-deps")" = "$_want" ]; then
    say "Dependencies match the current release ($_want); copying node_modules"
    if ! cp -a "$_cur/node_modules" "$_build/node_modules"; then
      fail "copying node_modules from the current release failed"
    fi
  else
    say "Dependencies differ from the current release; npm ci in the new release (no .env, no data folder)"
    if ! (cd "$_build" && clean_env npm ci --no-audit --no-fund); then
      fail "npm ci failed in $_build"
    fi
  fi
  printf '%s\n' "$_want" > "$_build/.aadi-deps"

  # Build, still with no runtime data in reach.
  say "npm run build"
  if ! (cd "$_build" && clean_env npm run build); then
    fail "npm run build failed in $_build"
  fi
  if [ ! -f "$_build/dist/index.js" ]; then
    fail "the build produced no dist/index.js"
  fi
  : > "$_build/.aadi-release-built"
  if [ -e "$_rel" ]; then
    mv "$_rel" "$AADI_RELEASES/.stale-$_sha-$(now_epoch)"
  fi
  mv "$_build" "$_rel"
  say "Built $_rel"
}

schema_supported() {
  # $1 release dir, $2 db version. Sets SUPPORTS.
  set -- "$1" "$2" $(tool release-schema "$1" 2>/dev/null || echo "- -")
  SUPPORTS="$4"
  case ",$4," in
    *",$2,"*) return 0 ;;
  esac
  return 1
}

# ---------------------------------------------------------------- stop
# Graceful stop: no new turn or write, ordinary work capped at SHUTDOWN_TIMEOUT_S, every
# write in flight waited for. Never killed: past the cap plus EXIT_GRACE_S with no write
# in flight the deploy gives up, and Aadi goes on draining until it exits by itself.
stop_aadi() {
  STOPPED_PID=""
  if ! pid="$(aadi_running_pid)"; then
    say "Aadi is not running; nothing to stop"
    return 0
  fi
  STOPPED_PID="$pid"
  say "Graceful stop: SIGTERM to Aadi pid $pid (ordinary work capped at ${SHUTDOWN_TIMEOUT_S}s; writes in flight are waited for)"
  kill -TERM "$pid" 2>/dev/null || true
  started="$(now_epoch)"
  last_note=0
  while aadi_app_alive "$pid"; do
    elapsed=$(( $(now_epoch) - started ))
    if [ "$elapsed" -ge $((SHUTDOWN_TIMEOUT_S + EXIT_GRACE_S)) ]; then
      inflight="$(tool heartbeat "$AADI_DATA/shutdown-state.json" inFlightWrites 2>/dev/null)"
      statepid="$(tool heartbeat "$AADI_DATA/shutdown-state.json" pid 2>/dev/null)"
      if [ "$statepid" = "$pid" ] && [ -n "$inflight" ] && [ "$inflight" -gt 0 ] 2>/dev/null; then
        if [ $((elapsed - last_note)) -ge 30 ]; then
          say "Aadi pid $pid still has $inflight external write(s) in flight; waiting (it is never killed mid-write)"
          last_note="$elapsed"
        fi
      else
        fail "Aadi pid $pid did not exit within $((SHUTDOWN_TIMEOUT_S + EXIT_GRACE_S))s of SIGTERM and reports no write in flight; it was not killed"
      fi
    fi
    sleep 1
  done
  say "Aadi pid $pid exited"
  # Essential: it drained and nothing was in flight at exit. Uncertain outcomes it left
  # are history: kept in the database, reported by the release check, never retried.
  if ! report="$(tool shutdown-report "$AADI_DATA/shutdown-report.json" "$pid" 2>&1)"; then
    fail "Aadi pid $pid was not shown to have stopped safely: $report"
  fi
  mkdir -p "$AADI_BACKUPS"
  cp "$AADI_DATA/shutdown-report.json" "$AADI_BACKUPS/shutdown-report-$pid-$(date -u +%Y%m%dT%H%M%SZ).json" 2>/dev/null || true
  say "Stopped safely: $report"
}

# ---------------------------------------------------------------- backup
backup_db() {
  # $1 release dir with node_modules, $2 label
  dest="$AADI_BACKUPS/aadi-$2-$(date -u +%Y%m%dT%H%M%SZ).db"
  if ! out="$(tool backup "$1" "$AADI_DATA/aadi.db" "$dest" 2>&1)"; then
    fail "database backup failed: $out"
  fi
  BACKUP="$dest"
  say "Backup verified (integrity ok): $out"
}

# ---------------------------------------------------------------- switch
switch_to() {
  # $1 sha to make current. previous becomes last_stable from deploy-state.json: the last
  # release that passed readiness and stability, written only when one does. A release
  # that failed, was interrupted or never finished is never written there, so it never
  # becomes previous. Nothing is guessed from current, which may be a release that just
  # failed: with no stable release on record, previous is left as it is.
  _keep="$(tool state-get "$STATE" last_stable)"
  if [ -z "$_keep" ]; then
    say "No release has reached stable on record; previous is left as it is ($(link_sha "$AADI_PREVIOUS" || echo none))."
  elif [ ! -d "$AADI_RELEASES/$_keep" ]; then
    say "The last stable release $_keep is not on disk; previous is left as it is ($(link_sha "$AADI_PREVIOUS" || echo none))."
  elif [ "$_keep" != "$1" ]; then
    ln -sfn "releases/$_keep" "$AADI_HOME/.previous.tmp" && mv -T "$AADI_HOME/.previous.tmp" "$AADI_PREVIOUS"
  fi
  ln -sfn "releases/$1" "$AADI_HOME/.current.tmp" && mv -T "$AADI_HOME/.current.tmp" "$AADI_CURRENT"
  say "current -> releases/$1 (previous -> $(link_sha "$AADI_PREVIOUS" || echo none))"
}

# One path for a deploy and a rollback: stop -> backup -> release check -> switch -> start
# -> ready -> stable.
cut_over() {
  # $1 sha, $2 release dir
  # Before anything is held or stopped.
  check_profile "$2"
  hold_starts
  # A supervisor started here runs the current release's script, the one known to work.
  start_supervisor "$(cd "$AADI_CURRENT" && pwd -P)" || fail "$WHY"
  PHASE=stopped
  stop_aadi
  tool state-set "$STATE" quiesced stopped_pid="${STOPPED_PID:-none}"
  backup_db "$2" "pre-$KIND-$(printf '%s' "$1" | cut -c1-7)"
  tool state-set "$STATE" backed-up backup="$BACKUP"
  check_release "$2" "$BACKUP"
  tool state-merge "$STATE" unresolved_writes="${UNRESOLVED:-0}"
  switch_to "$1"
  PHASE=switched
  rm -f "$AADI_SUP/hold"
  tool state-set "$STATE" switched
  release_starts
  say "Stop lock released; the supervisor starts $1"
  await_ready "$1"
  tool state-set "$STATE" ready pid="$READY_PID"
  await_stable
  tool state-set "$STATE" stable
}

# ---------------------------------------------------------------- prune
prune_releases() {
  # current, previous and the last stable release (the rollback target on record) are
  # always kept and count toward KEEP_RELEASES; the newest others fill what is left.
  # Folders still being built (.build-*) are never in this list.
  keep_cur="$(link_sha "$AADI_CURRENT" || true)"
  keep_prev="$(link_sha "$AADI_PREVIOUS" || true)"
  keep_stable="$(tool state-get "$STATE" last_stable)"
  slots="$KEEP_RELEASES"
  if [ -n "$keep_cur" ] && [ -d "$AADI_RELEASES/$keep_cur" ]; then
    slots=$((slots - 1))
  fi
  if [ -n "$keep_prev" ] && [ "$keep_prev" != "$keep_cur" ] && [ -d "$AADI_RELEASES/$keep_prev" ]; then
    slots=$((slots - 1))
  fi
  if [ -n "$keep_stable" ] && [ "$keep_stable" != "$keep_cur" ] && [ "$keep_stable" != "$keep_prev" ] && [ -d "$AADI_RELEASES/$keep_stable" ]; then
    slots=$((slots - 1))
  fi
  for d in $(ls -1t "$AADI_RELEASES" 2>/dev/null); do
    case "$d" in
      "$keep_cur"|"$keep_prev"|"$keep_stable")
        continue
        ;;
    esac
    if [ "$slots" -gt 0 ]; then
      slots=$((slots - 1))
      continue
    fi
    rm -rf "${AADI_RELEASES:?}/$d"
    say "Pruned release $d"
  done
  for d in "$AADI_RELEASES"/.build-* "$AADI_RELEASES"/.stale-* "$AADI_BACKUPS"/.release-check-*; do
    [ -e "$d" ] || continue
    case "$d" in
      "$AADI_RELEASES"/.build-*)
        owner="${d##*-}"
        if [ -n "$owner" ] && kill -0 "$owner" 2>/dev/null; then
          say "Keeping $d (being built by pid $owner)"
          continue
        fi
        ;;
    esac
    rm -rf "$d"
    say "Removed leftover $d"
  done
  # Each Mac command extracts its own deploy-tools/<id>/. Another one is removed only when
  # it is over an hour old and no process runs from it or names it, so a deploy, a
  # migration or a follow still using it keeps it. If that cannot be checked, it is kept.
  own="$(cd "$HERE/../.." && pwd -P)"
  for d in "$AADI_HOME"/deploy-tools/*; do
    [ -d "$d" ] || continue
    [ "$(cd "$d" && pwd -P)" != "$own" ] || continue
    [ -n "$(find "$d" -maxdepth 0 -mmin +60 2>/dev/null)" ] || continue
    users="$(tool old-aadi "$d" "$$" 2>/dev/null)" || continue
    [ -z "$users" ] || continue
    rm -rf "$d"
    say "Removed unused deploy tools $d"
  done
}

# ================================================================ modes
mkdir -p "$AADI_SUP" "$AADI_LOGS" "$AADI_BACKUPS" "$AADI_RELEASES"
MODE="${1:-}"
YES=0
for arg in "$@"; do
  [ "$arg" = --yes ] && YES=1
done
BUILD_ONLY=0
KIND=deploy
SHA=""
CURRENT_SHA="$(link_sha "$AADI_CURRENT" || true)"
RETRY_CMD="npm run deploy -- ${MODE:-<sha>}"

case "$MODE" in
  ""|-h|--help)
    usage
    ;;
  --status)
    print_status
    exit 0
    ;;
  --follow)
    log="${2:-}"
    want="${3:-}"
    [ -n "$log" ] || usage
    offset=0
    t0="$(now_epoch)"
    while :; do
      if [ -f "$log" ]; then
        size="$(wc -c < "$log" | tr -d ' ')"
        if [ "$size" -gt "$offset" ]; then
          tail -c +"$((offset + 1))" "$log" | head -c "$((size - offset))"
          offset="$size"
        fi
      fi
      # The deploy writes its first line once it holds the lock (or when it refuses), so
      # an empty log means it has not got that far yet.
      if [ "$offset" -gt 0 ] && lock_is_free; then
        if [ -f "$log" ]; then
          tail -c +"$((offset + 1))" "$log"
        fi
        break
      fi
      if [ "$offset" -eq 0 ] && [ $(( $(now_epoch) - t0 )) -ge 60 ]; then
        say "The deploy wrote nothing to $log within 60s. Check: npm run deploy -- --status"
        exit 1
      fi
      sleep 1
    done
    st="$(tool state-get "$STATE" state)"
    if [ "$st" = stable ] && { [ -z "$want" ] || [ "$(tool state-get "$STATE" sha)" = "$want" ]; }; then
      exit 0
    fi
    exit 1
    ;;
  --resume)
    take_lock
    if [ ! -f "$AADI_CURRENT/dist/index.js" ]; then
      say "Refused: there is no current release to start ($AADI_CURRENT). Nothing was changed."
      exit 5
    fi
    say "Releasing the supervisor hold; it starts current ($(link_sha "$AADI_CURRENT" || echo none))."
    rm -f "$AADI_SUP/hold"
    if ! start_supervisor "$(cd "$AADI_CURRENT" && pwd -P)"; then
      say "FAILED: $WHY"
      exit 1
    fi
    tool state-merge "$STATE" resumed_at="$(now_iso)"
    exit 0
    ;;
  --prune)
    take_lock
    prune_releases
    exit 0
    ;;
  --build-only)
    SHA="${2:-}"
    valid_sha "$SHA" || { say "Usage: deploy.sh --build-only <full 40-character sha>"; exit 64; }
    BUILD_ONLY=1
    take_lock
    build_release "$SHA"
    exit 0
    ;;
  --rollback)
    take_lock
    prev="$(link_sha "$AADI_PREVIOUS" || true)"
    if [ -z "$prev" ] || [ "$prev" = "$CURRENT_SHA" ]; then
      say "Refused: there is no previous release to roll back to. Nothing was changed."
      exit 5
    fi
    PREV_REL="$(release_dir "$prev")"
    if [ ! -f "$PREV_REL/.aadi-release-built" ] || [ ! -f "$PREV_REL/dist/index.js" ]; then
      say "Refused: the previous release $prev is not a complete build. Nothing was changed."
      exit 5
    fi
    if ! dbv="$(tool db-version "$PREV_REL" "$AADI_DATA/aadi.db" 2>&1)"; then
      say "Refused: could not read the database schema version: $dbv. Nothing was changed."
      exit 5
    fi
    if ! schema_supported "$PREV_REL" "$dbv"; then
      say "Refused: the database is at schema version $dbv and the previous release $prev supports only [${SUPPORTS:-none declared}]. Nothing was changed."
      exit 6
    fi
    pid="$(aadi_running_pid || echo none)"
    echo "Rollback plan (owner-authorized only):"
    echo "  1. stop Aadi $CURRENT_SHA (pid $pid) gracefully: no new turns or writes, ordinary work"
    echo "     capped at ${SHUTDOWN_TIMEOUT_S}s, writes in flight waited for; it is never killed"
    echo "  2. back up the database into $AADI_BACKUPS (backup API, integrity-checked)"
    echo "  3. $prev checks a copy that it keeps every unresolved external write and repeats none"
    echo "  4. point current at releases/$prev and start it"
    echo "  5. wait for readiness (${READY_TIMEOUT_S}s) and stability (${STABLE_WINDOW_S}s)"
    echo "  The database (schema version $dbv) is supported by $prev [$SUPPORTS]; nothing in it is changed."
    if [ "$YES" != 1 ]; then
      echo "Nothing was done. To proceed: npm run deploy -- --rollback --yes"
      exit 0
    fi
    KIND=rollback
    SHA="$prev"
    RETRY_CMD="npm run deploy -- --rollback --yes"
    tool state-new "$STATE" rollback "$prev" replaced="$CURRENT_SHA" log="${DEPLOY_LOG:-}" tools="$HERE"
    ensure_space "$AADI_DATA/aadi.db"
    cut_over "$prev" "$PREV_REL"
    say "Rolled back: $prev is running (pid $READY_PID)."
    exit 0
    ;;
  -*)
    usage
    ;;
esac

# ---------------------------------------------------------------- deploy <sha>
SHA="$MODE"
if ! valid_sha "$SHA"; then
  say "Refused: deploy needs a full 40-character commit sha, got '$SHA'."
  exit 64
fi
take_lock
if [ ! -L "$AADI_CURRENT" ] || [ ! -f "$AADI_DATA/aadi.db" ]; then
  say "Refused: this phone is not on the release layout yet (no $AADI_CURRENT or no $AADI_DATA/aadi.db). See docs/DEPLOY.md, Migration. Nothing was changed."
  exit 7
fi
# The last attempt, as recorded. One that did not finish is reported, and this run goes on
# from what is on disk: every step below is safe to repeat.
last_state="$(tool state-get "$STATE" state)"
if [ -n "$last_state" ] && [ "$last_state" != stable ]; then
  say "The last deploy did not finish (state: $last_state); going on from what is on disk:"
  tool state-print "$STATE" | sed 's/^/  /'
fi
if [ "$CURRENT_SHA" = "$SHA" ] && [ "$last_state" = stable ] && pid="$(aadi_running_pid)" &&
  [ "$(tool heartbeat "$AADI_DATA/.aadi-heartbeat" sha 2>/dev/null)" = "$SHA" ]; then
  say "Nothing to do: $SHA is the current, stable release and runs as pid $pid."
  exit 0
fi
REL="$(release_dir "$SHA")"

tool state-new "$STATE" deploy "$SHA" replaced="${CURRENT_SHA:-}" log="${DEPLOY_LOG:-}" tools="$HERE"
say "Deploying $SHA (current: ${CURRENT_SHA:-none})"

# Build into its own release folder while the old Aadi keeps running.
ensure_space "$AADI_DATA/aadi.db"
build_release "$SHA"
tool state-set "$STATE" built release="$REL"

# Schema: refuse a release that does not support this database, before stopping anything.
if ! DB_SCHEMA="$(tool db-version "$REL" "$AADI_DATA/aadi.db" 2>&1)"; then
  fail "could not read the database schema version: $DB_SCHEMA"
fi
if ! schema_supported "$REL" "$DB_SCHEMA"; then
  fail "release $SHA supports database schema versions [${SUPPORTS:-none declared}], not $DB_SCHEMA"
fi
tool state-merge "$STATE" db_schema="$DB_SCHEMA" release_supports="$SUPPORTS"
say "Database schema version $DB_SCHEMA; release supports [$SUPPORTS]"
ensure_space "$AADI_DATA/aadi.db"

cut_over "$SHA" "$REL"
prune_releases
sh "$REL/scripts/write-version.sh" "$REL" "$SHA" || say "Warning: could not write VERSION into $REL"
say "Deployed $SHA (pid $READY_PID)."
exit 0
