#!/bin/sh
# One-time move from the old layout (~/aadi-agent, run by `while true; npm start`) to
# the release layout (docs/DEPLOY.md). Stage 2 only: run it by hand, step by step.
#
#   migrate-to-releases.sh prepare <sha>   create ~/aadi, copy the non-database runtime
#                                          files (checksums verified, originals kept) and
#                                          build releases/<sha>. The running Aadi is untouched.
#   migrate-to-releases.sh cutover <sha>   quiesce the old Aadi, reconcile every mutable
#                                          runtime file again, move the database with the
#                                          SQLite backup API (checksums and row counts
#                                          compared, any mismatch refuses), then start the
#                                          supervisor on releases/<sha>.
#
# Nothing here deletes or rewrites the old folder. Nothing rolls back on its own.
set -u
HERE="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
. "$HERE/settings.sh"
TOOL="$HERE/deploy-tool.cjs"
OLD="${AADI_OLD_DIR:-$HOME/aadi-agent}"
BOOT_SCRIPT="${AADI_BOOT_SCRIPT:-$HOME/.termux/boot/start-aadi.sh}"
OLD_APP_RE='node_modules/tsx/dist/preflight\.cjs|node_modules/\.bin/tsx src/index\.ts|tsx src/index\.ts'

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

preflight() {
  for cmd in git flock node npm tmux sha256sum tar; do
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

    # Quiesce the old Aadi. The old code stops polling and its jobs on the first SIGTERM
    # but cannot report writes in flight and does not exit by itself, so wait past the
    # cap plus Google's own 30 s request timeout before closing its tmux session.
    old_pids="$(pgrep -f "$OLD_APP_RE" | tr '\n' ' ')"
    if [ -n "$old_pids" ]; then
      say "Graceful stop of the old Aadi ($old_pids): SIGTERM stops its polling and jobs"
      # shellcheck disable=SC2086
      kill -TERM $old_pids 2>/dev/null || true
      wait_s=$((SHUTDOWN_TIMEOUT_S + 35))
      say "Waiting ${wait_s}s for its current turn and any write in flight to finish"
      sleep "$wait_s"
    else
      say "The old Aadi is not running"
    fi
    tmux kill-session -t aadi 2>/dev/null || true
    n=0
    while pgrep -f "$OLD_APP_RE" >/dev/null 2>&1 && [ "$n" -lt 30 ]; do
      sleep 1
      n=$((n + 1))
    done
    if pgrep -f "$OLD_APP_RE" >/dev/null 2>&1; then
      refuse "the old Aadi is still running ($(pgrep -f "$OLD_APP_RE" | tr '\n' ' ')); nothing was moved. Stop it, then run cutover again"
    fi
    say "The old Aadi is stopped. To restart it unchanged at any point before the start below:"
    say "  tmux new-session -d -s aadi 'cd $OLD && while true; do npm start; sleep 5; done'"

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
    t0="$(now_epoch)"
    first=""
    while [ $(( $(now_epoch) - t0 )) -lt "$READY_TIMEOUT_S" ]; do
      set -- $(tool heartbeat-line "$AADI_DATA/.aadi-heartbeat" 2>/dev/null || echo "- - - - -")
      pid="$(aadi_running_pid || true)"
      if [ -n "$pid" ] && [ "$2" = "$pid" ] && [ "$1" = "$SHA" ] && [ "$3" != "-" ] && [ "$3" -ge 1 ] 2>/dev/null; then
        if [ -z "$first" ]; then
          first="$4"
        elif [ "$4" != "$first" ]; then
          tool state-set "$AADI_DEPLOY_STATE" ready pid="$pid"
          sh "$REL/scripts/write-version.sh" "$REL" "$SHA" || true
          tool state-set "$AADI_DEPLOY_STATE" stable
          say "Migrated: Aadi $SHA runs from $AADI_CURRENT (pid $pid) with data in $AADI_DATA."
          exit 0
        fi
      fi
      sleep "$POLL_S"
    done
    printf 'migration readiness failed at %s\n' "$(now_iso)" > "$AADI_SUP/hold"
    tool state-set "$AADI_DEPLOY_STATE" failed reason="not ready within ${READY_TIMEOUT_S}s after the cutover" \
      recovery="The supervisor is held. Logs: $AADI_LOGS. The old folder $OLD is unchanged but its database is now older than $AADI_DATA/aadi.db."
    say "FAILED: not ready within ${READY_TIMEOUT_S}s. The supervisor is held (nothing restarts). Logs: $AADI_LOGS/aadi.log and supervisor.log."
    say "The old folder is unchanged, but anything Aadi did since the start above is only in $AADI_DATA/aadi.db."
    exit 1
    ;;

  *)
    refuse "usage: migrate-to-releases.sh prepare|cutover <full 40-character sha>"
    ;;
esac
