#!/bin/sh
# Aadi phone deploy (docs/DEPLOY.md). Usage:
#   deploy.sh <sha> [--retry]   deploy one exact commit already pushed to ~/aadi/repo.git
#   deploy.sh --status          the last deploy's state, the supervisor and the heartbeat
#   deploy.sh --resume          release the supervisor hold (start whatever current is)
#   deploy.sh --rollback [--yes] owner-authorized: start the previous release
#   deploy.sh --prune           remove old releases (keeps current, previous, in-progress)
#   deploy.sh --build-only <sha> build releases/<sha> only (the migration uses this)
#   deploy.sh --follow <log> [sha] print a running deploy's log until it finishes
#
# Order: lock -> release from repo.git -> dependencies -> build (no runtime data, no .env)
# -> schema check -> hold + graceful stop -> backup -> switch -> start -> ready -> stable
# -> prune -> VERSION -> unlock. Each stage is written durably to deploy-state.json.
# A failure after the stop leaves the supervisor held and prints exact recovery steps.
# Nothing here rolls back or restarts on its own, and nothing ever sends SIGKILL.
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
  exec 8>>"$AADI_DEPLOY_LOCK"
  if ! flock -n 8; then
    say "Refused: another deploy holds $AADI_DEPLOY_LOCK. Nothing was changed."
    say "Its state:"
    tool state-print "$STATE"
    exit 3
  fi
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

# A minimal environment for npm: no .env values, no AADI_DATA_DIR, no credential
# paths. Only what npm and Termux need to run at all.
clean_env() {
  env -i \
    HOME="$HOME" PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" LANG="${LANG:-C.UTF-8}" \
    ${PREFIX:+PREFIX="$PREFIX"} ${LD_PRELOAD:+LD_PRELOAD="$LD_PRELOAD"} \
    ${ANDROID_ROOT:+ANDROID_ROOT="$ANDROID_ROOT"} ${ANDROID_DATA:+ANDROID_DATA="$ANDROID_DATA"} \
    "$@"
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
  elif [ -f "$AADI_SUP/hold" ]; then
    echo "Supervisor: held: $(head -n 1 "$AADI_SUP/hold")"
  else
    echo "Supervisor: not held"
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

recovery_text() {
  # $1: before-switch | after-switch ; $2: sha ; $3: previous sha
  if [ "$1" = before-switch ]; then
    printf '%s' "Aadi was asked to stop (SIGTERM, never killed) and the supervisor is held; current still points to ${3:-the previous release}.\\nStart the previous release unchanged: npm run deploy -- --resume   (phone: sh ~/aadi/current/scripts/phone/deploy.sh --resume)\\nRetry this deploy: npm run deploy -- $2 --retry"
  else
    printf '%s' "current points to the new release $2 and the supervisor is held (no restart will happen).\\nStart the previous release unchanged: npm run deploy -- --rollback --yes   (stops $2 gracefully, re-points current to ${3:-previous}, starts it)\\nKeep $2: npm run deploy -- --resume   (releases the hold)\\nRetry: npm run deploy -- $2 --retry"
  fi
}

# Before the stop: Aadi keeps running unchanged.
fail_before_stop() {
  if [ "$BUILD_ONLY" = 1 ]; then
    say "FAILED (build only, nothing else touched): $1"
    exit 1
  fi
  tool state-set "$STATE" failed reason="$1" recovery="Aadi was not stopped and still runs ${CURRENT_SHA:-the current release} unchanged.\\nRetry: npm run deploy -- $SHA --retry"
  say "FAILED (Aadi untouched): $1"
  say "Aadi was not stopped and still runs ${CURRENT_SHA:-the current release} unchanged. Retry: npm run deploy -- $SHA --retry"
  exit 1
}

# After the stop: keep the supervisor held, record why, say exactly how to recover.
fail_after_stop() {
  printf 'deploy %s failed at %s: %s\n' "$SHA" "$(now_iso)" "$1" > "$AADI_SUP/hold"
  text="$(recovery_text "$PHASE" "$SHA" "$PREV_SHA")"
  tool state-set "$STATE" failed reason="$1" recovery="$text"
  say "FAILED: $1"
  say "Recovery:"
  printf '%b\n' "$text" | sed 's/^/  /'
  exit 1
}

# ---------------------------------------------------------------- build (b-d)
build_release() {
  # $1 sha. Leaves releases/<sha> built, or exits through fail_before_stop.
  _sha="$1"
  _rel="$(release_dir "$_sha")"
  if [ -f "$_rel/.aadi-release-built" ]; then
    say "Release $_sha is already built; reusing it unchanged."
    return 0
  fi
  if ! git --git-dir="$AADI_REPO" cat-file -e "$_sha^{commit}" 2>/dev/null; then
    fail_before_stop "commit $_sha is not in $AADI_REPO (push it from the Mac first)"
  fi
  _build="$AADI_RELEASES/.build-$_sha-$$"
  mkdir -p "$_build"
  if [ "$BUILD_ONLY" != 1 ]; then
    tool state-merge "$STATE" building="$_build" >/dev/null 2>&1 || true
  fi
  say "Creating $_build from repo.git (git archive)"
  if ! git --git-dir="$AADI_REPO" archive --format=tar -o "$_build.tar" "$_sha"; then
    rm -rf "$_build" "$_build.tar"
    fail_before_stop "git archive of $_sha failed"
  fi
  if ! tar -xf "$_build.tar" -C "$_build"; then
    rm -rf "$_build" "$_build.tar"
    fail_before_stop "unpacking $_sha failed"
  fi
  rm -f "$_build.tar"
  printf '%s\n' "$_sha" > "$_build/RELEASE_SHA"

  # c. Dependencies: reuse only on an exact match, by copying; never touch the running release.
  _lock="$(sha256sum "$_build/package-lock.json" | cut -d' ' -f1)"
  _want="lock=$_lock node=$(node -v) platform=$(node -p 'process.platform + "-" + process.arch')"
  _cur="$(cd "$AADI_CURRENT" 2>/dev/null && pwd -P || true)"
  if [ -n "$_cur" ] && [ -d "$_cur/node_modules" ] && [ -f "$_cur/.aadi-deps" ] && [ "$(cat "$_cur/.aadi-deps")" = "$_want" ]; then
    say "Dependencies match the current release ($_want); copying node_modules"
    if ! cp -a "$_cur/node_modules" "$_build/node_modules"; then
      fail_before_stop "copying node_modules from the current release failed"
    fi
  else
    say "Dependencies differ from the current release; npm ci in the new release (no .env, no data folder)"
    if ! (cd "$_build" && clean_env npm ci --no-audit --no-fund); then
      fail_before_stop "npm ci failed in $_build"
    fi
  fi
  printf '%s\n' "$_want" > "$_build/.aadi-deps"

  # d. Build, still with no runtime data in reach.
  say "npm run build"
  if ! (cd "$_build" && clean_env npm run build); then
    fail_before_stop "npm run build failed in $_build"
  fi
  if [ ! -f "$_build/dist/index.js" ]; then
    fail_before_stop "the build produced no dist/index.js"
  fi
  : > "$_build/.aadi-release-built"
  if [ -e "$_rel" ]; then
    mv "$_rel" "$AADI_RELEASES/.stale-$_sha-$(now_epoch)"
  fi
  mv "$_build" "$_rel"
  say "Built $_rel"
}

# ---------------------------------------------------------------- quiesce (f)
quiesce() {
  # $1 label for the hold/intent. Sets STOPPED_PID.
  label="$1"
  printf '%s at %s\n' "$label" "$(now_iso)" > "$AADI_SUP/hold"
  say "Supervisor held ($label)"
  STOPPED_PID=""
  if pid="$(aadi_running_pid)"; then
    STOPPED_PID="$pid"
    printf 'pid=%s\nreason=%s\n' "$pid" "$label" > "$AADI_SUP/intent"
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
          fail_after_stop "Aadi pid $pid did not exit within $((SHUTDOWN_TIMEOUT_S + EXIT_GRACE_S))s of SIGTERM and reports no write in flight; it was not killed"
        fi
      fi
      sleep 1
    done
    say "Aadi pid $pid exited"
    if ! report="$(tool shutdown-report "$AADI_DATA/shutdown-report.json" "$pid" 2>&1)"; then
      fail_after_stop "the shutdown was not clean: $report"
    fi
  else
    say "Aadi is not running; nothing to stop"
  fi
}

# Unresolved external writes (deploy-tool.cjs WRITE_CHECKS). Never filtered by when a
# process started, so restarting, --resume or --retry cannot hide one; nothing here
# deletes, changes or retries a record.
unresolved_writes_text() {
  printf '%s. Check each one (Gmail Sent, the calendar) and resolve it by hand as docs/DEPLOY.md says; nothing resolves it automatically' "$1"
}

# Before anything is stopped: every unresolved row except a live claim the running
# process may hold for a write in flight now (claimed since it started). With no Aadi
# running nothing is in flight, so every row counts. Aadi is untouched if this refuses.
precheck_writes() {
  # $1 release dir with node_modules
  if ! _pid="$(aadi_running_pid)"; then
    PRECHECK_FOUND="$(tool check-writes "$1" "$AADI_DATA/aadi.db" all 2>&1)"
    return $?
  fi
  _since="-"
  set -- "$1" $(tool heartbeat-line "$AADI_DATA/.aadi-heartbeat" 2>/dev/null || echo "- - - - -")
  if [ "$3" = "$_pid" ] && [ "$6" != "-" ]; then
    _since="$6"
  fi
  PRECHECK_FOUND="$(tool check-writes "$1" "$AADI_DATA/aadi.db" before-stop "$_since" 2>&1)"
}

# After the stop: every unresolved write, whatever its age.
check_writes() {
  # $1 release dir with node_modules
  if ! found="$(tool check-writes "$1" "$AADI_DATA/aadi.db" all 2>&1)"; then
    fail_after_stop "external writes are unresolved: $(unresolved_writes_text "$found")"
  fi
  say "No external write in flight or unresolved"
}

# ---------------------------------------------------------------- backup (g)
backup_db() {
  # $1 release dir with node_modules, $2 label
  dest="$AADI_BACKUPS/aadi-$2-$(date -u +%Y%m%dT%H%M%SZ).db"
  if ! out="$(tool backup "$1" "$AADI_DATA/aadi.db" "$dest" 2>&1)"; then
    fail_after_stop "database backup failed: $out"
  fi
  BACKUP="$dest"
  say "Backup verified (integrity ok): $out"
}

# ---------------------------------------------------------------- switch (h)
switch_to() {
  # $1 sha to make current
  _old="$(readlink "$AADI_CURRENT" 2>/dev/null || true)"
  if [ -n "$_old" ] && [ "$_old" != "releases/$1" ]; then
    ln -sfn "$_old" "$AADI_HOME/.previous.tmp" && mv -T "$AADI_HOME/.previous.tmp" "$AADI_PREVIOUS"
  fi
  ln -sfn "releases/$1" "$AADI_HOME/.current.tmp" && mv -T "$AADI_HOME/.current.tmp" "$AADI_CURRENT"
  say "current -> releases/$1 (previous -> ${_old:-none})"
}

# ---------------------------------------------------------------- readiness (i)
await_ready() {
  # $1 sha. Sets READY_PID.
  t0="$(now_epoch)"
  first_at=""
  first_pid=""
  READY_PID=""
  last=""
  while [ $(( $(now_epoch) - t0 )) -lt "$READY_TIMEOUT_S" ]; do
    if [ -f "$AADI_SUP/stopped" ]; then
      fail_after_stop "the supervisor stopped: $(cat "$AADI_SUP/stopped")"
    fi
    pid="$(aadi_running_pid || true)"
    set -- $(tool heartbeat-line "$AADI_DATA/.aadi-heartbeat" 2>/dev/null || echo "- - - - -")
    last="pid=${pid:-none} heartbeat sha=$1 pid=$2 getUpdates=$3 at=$4"
    if [ -n "$pid" ] && [ "$2" = "$pid" ] && [ "$1" = "$SHA_TARGET" ] && [ "$3" != "-" ] && [ "$3" -ge 1 ] 2>/dev/null; then
      if [ -z "$first_at" ] || [ "$first_pid" != "$pid" ]; then
        first_at="$4"
        first_pid="$pid"
      elif [ "$4" != "$first_at" ]; then
        READY_PID="$pid"
        say "Ready: pid $pid runs $1, getUpdates completed $3, heartbeat advancing ($first_at -> $4)"
        return 0
      fi
    fi
    sleep "$POLL_S"
  done
  fail_after_stop "not ready within ${READY_TIMEOUT_S}s (last seen: $last)"
}

await_stable() {
  t0="$(now_epoch)"
  while [ $(( $(now_epoch) - t0 )) -lt "$STABLE_WINDOW_S" ]; do
    pid="$(aadi_running_pid || true)"
    if [ "$pid" != "$READY_PID" ]; then
      fail_after_stop "pid $READY_PID did not stay up for ${STABLE_WINDOW_S}s (now: ${pid:-not running})"
    fi
    sleep "$POLL_S"
  done
  say "Stable: pid $READY_PID stayed up for ${STABLE_WINDOW_S}s"
}

# ---------------------------------------------------------------- prune (j)
prune_releases() {
  # current and previous are always kept and count toward KEEP_RELEASES; the newest
  # others fill what is left. Folders still being built (.build-*) are never in this list.
  keep_cur="$(link_sha "$AADI_CURRENT" || true)"
  keep_prev="$(link_sha "$AADI_PREVIOUS" || true)"
  slots="$KEEP_RELEASES"
  if [ -n "$keep_cur" ] && [ -d "$AADI_RELEASES/$keep_cur" ]; then
    slots=$((slots - 1))
  fi
  if [ -n "$keep_prev" ] && [ "$keep_prev" != "$keep_cur" ] && [ -d "$AADI_RELEASES/$keep_prev" ]; then
    slots=$((slots - 1))
  fi
  for d in $(ls -1t "$AADI_RELEASES" 2>/dev/null); do
    case "$d" in
      "$keep_cur"|"$keep_prev")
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
  for d in "$AADI_RELEASES"/.build-* "$AADI_RELEASES"/.stale-*; do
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
}

supervisor_alive() {
  [ -f "$AADI_SUP/supervisor.pid" ] || return 1
  [ ! -f "$AADI_SUP/stopped" ] || return 1
  kill -0 "$(cat "$AADI_SUP/supervisor.pid")" 2>/dev/null
}

schema_supported() {
  # $1 release dir, $2 db version
  set -- "$1" "$2" $(tool release-schema "$1" 2>/dev/null || echo "- -")
  SUPPORTS="$4"
  case ",$4," in
    *",$2,"*) return 0 ;;
  esac
  return 1
}

current_state_blocks() {
  # Refuse when the last deploy is unfinished or failed, unless --retry.
  st="$(tool state-get "$STATE" state)"
  if [ -n "$st" ] && [ "$st" != stable ] && [ "$RETRY" != 1 ]; then
    say "Refused: the last deploy is not finished (state: $st). Nothing was changed."
    tool state-print "$STATE" | sed 's/^/  /'
    say "Recover as the state says, or retry explicitly: npm run deploy -- <sha> --retry"
    exit 4
  fi
}

# ================================================================ modes
mkdir -p "$AADI_SUP" "$AADI_LOGS" "$AADI_BACKUPS" "$AADI_RELEASES"
MODE="${1:-}"
RETRY=0
YES=0
for arg in "$@"; do
  case "$arg" in
    --retry) RETRY=1 ;;
    --yes) YES=1 ;;
  esac
done
PHASE=before-switch
BUILD_ONLY=0
PREV_SHA=""
CURRENT_SHA="$(link_sha "$AADI_CURRENT" || true)"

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
    say "Releasing the supervisor hold; it starts current ($(link_sha "$AADI_CURRENT" || echo none))."
    rm -f "$AADI_SUP/hold"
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
    cur="$(link_sha "$AADI_CURRENT" || true)"
    prev="$(link_sha "$AADI_PREVIOUS" || true)"
    if [ -z "$prev" ] || [ "$prev" = "$cur" ]; then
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
    if ! supervisor_alive; then
      say "Refused: the supervisor is not running, so nothing could start $prev. Nothing was changed."
      exit 5
    fi
    if ! precheck_writes "$PREV_REL"; then
      say "Refused: external writes are unresolved: $(unresolved_writes_text "$PRECHECK_FOUND"). Nothing was changed."
      exit 8
    fi
    pid="$(aadi_running_pid || echo none)"
    echo "Rollback plan (owner-authorized only):"
    echo "  1. hold the supervisor, then stop Aadi $cur (pid $pid) gracefully: no new turns or writes,"
    echo "     ordinary work capped at ${SHUTDOWN_TIMEOUT_S}s, writes in flight waited for"
    echo "  2. back up the database into $AADI_BACKUPS (backup API, integrity-checked)"
    echo "  3. point current at releases/$prev (previous becomes $cur) and start it"
    echo "  4. wait for readiness (${READY_TIMEOUT_S}s) and stability (${STABLE_WINDOW_S}s)"
    echo "  The database (schema version $dbv) is supported by $prev [$SUPPORTS]; nothing in it is changed."
    if [ "$YES" != 1 ]; then
      echo "Nothing was done. To proceed: npm run deploy -- --rollback --yes"
      exit 0
    fi
    SHA="$prev"
    SHA_TARGET="$prev"
    PREV_SHA="$cur"
    tool state-new "$STATE" rollback "$prev" previous="$cur" log="${DEPLOY_LOG:-}"
    quiesce "rollback to $prev"
    check_writes "$PREV_REL"
    tool state-set "$STATE" quiesced stopped_pid="${STOPPED_PID:-none}"
    backup_db "$PREV_REL" "pre-rollback-$(printf '%s' "$prev" | cut -c1-7)"
    tool state-set "$STATE" backed-up backup="$BACKUP"
    switch_to "$prev"
    PHASE=after-switch
    tool state-set "$STATE" switched
    rm -f "$AADI_SUP/hold"
    tool state-set "$STATE" starting
    await_ready "$prev"
    tool state-set "$STATE" ready pid="$READY_PID"
    await_stable
    tool state-set "$STATE" stable
    say "Rolled back: $prev is running (pid $READY_PID)."
    exit 0
    ;;
  -*)
    usage
    ;;
esac

# ---------------------------------------------------------------- deploy <sha>
SHA="$MODE"
SHA_TARGET="$SHA"
if ! valid_sha "$SHA"; then
  say "Refused: deploy needs a full 40-character commit sha, got '$SHA'."
  exit 64
fi
take_lock
if [ ! -L "$AADI_CURRENT" ] || [ ! -f "$AADI_DATA/aadi.db" ]; then
  say "Refused: this phone is not on the release layout yet (no $AADI_CURRENT or no $AADI_DATA/aadi.db). See docs/DEPLOY.md, Migration. Nothing was changed."
  exit 7
fi
if ! supervisor_alive; then
  say "Refused: the supervisor is not running, so nothing could start a new release. Start it in tmux (docs/DEPLOY.md). Nothing was changed."
  exit 7
fi
current_state_blocks
REL="$(release_dir "$SHA")"
PREV_SHA="$CURRENT_SHA"
if [ "$CURRENT_SHA" = "$SHA" ]; then
  # A retry after a failure past the switch: current already points here.
  PREV_SHA="$(link_sha "$AADI_PREVIOUS" || true)"
  if [ "$(tool state-get "$STATE" state)" = stable ]; then
    say "Nothing to do: $SHA is already the current, stable release."
    exit 0
  fi
fi

# a. recorded as started
tool state-new "$STATE" deploy "$SHA" previous="${PREV_SHA:-}" log="${DEPLOY_LOG:-}"
say "Deploying $SHA (current: ${CURRENT_SHA:-none})"

# b-d. build into its own release folder while the old Aadi keeps running
build_release "$SHA"
tool state-set "$STATE" built release="$REL"

# e. schema: record it, and refuse a release that does not support this database
if ! DB_SCHEMA="$(tool db-version "$REL" "$AADI_DATA/aadi.db" 2>&1)"; then
  fail_before_stop "could not read the database schema version: $DB_SCHEMA"
fi
if ! schema_supported "$REL" "$DB_SCHEMA"; then
  fail_before_stop "release $SHA supports database schema versions [${SUPPORTS:-none declared}], not $DB_SCHEMA"
fi
tool state-merge "$STATE" db_schema="$DB_SCHEMA" release_supports="$SUPPORTS"
say "Database schema version $DB_SCHEMA; release supports [$SUPPORTS]"

# f. refuse before stopping anything while a write is unresolved; then hold, graceful
# stop, and confirm again that no write is in flight or unresolved
if ! precheck_writes "$REL"; then
  fail_before_stop "external writes are unresolved: $(unresolved_writes_text "$PRECHECK_FOUND")"
fi
if ! supervisor_alive; then
  fail_before_stop "the supervisor is not running (start it in tmux: scripts/phone/supervise.sh), so nothing could start the new release"
fi
quiesce "deploy $SHA"
check_writes "$REL"
tool state-set "$STATE" quiesced stopped_pid="${STOPPED_PID:-none}"

# g. backup (STOP on failure)
backup_db "$REL" "pre-$(printf '%s' "$SHA" | cut -c1-7)"
tool state-set "$STATE" backed-up backup="$BACKUP"

# h. switch, release the hold: the supervisor starts the new release
switch_to "$SHA"
PHASE=after-switch
tool state-set "$STATE" switched
rm -f "$AADI_SUP/hold"
say "Hold released; the supervisor starts $SHA"
tool state-set "$STATE" starting

# i. readiness, then stability
await_ready "$SHA"
tool state-set "$STATE" ready pid="$READY_PID"
await_stable
tool state-set "$STATE" stable

# j. prune
prune_releases

# k. VERSION, then the lock is released on exit
sh "$REL/scripts/write-version.sh" "$REL" "$SHA" || say "Warning: could not write VERSION into $REL"
say "Deployed $SHA (pid $READY_PID)."
exit 0
