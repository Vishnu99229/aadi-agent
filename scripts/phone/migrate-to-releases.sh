#!/bin/sh
# One-time move from the old layout (~/aadi-agent, run by `while true; npm start` in tmux
# session aadi) to the release layout (docs/DEPLOY.md). From the Mac:
#   npm run deploy -- --migrate <sha>
# or on the phone: sh <scripts/phone of that sha>/migrate-to-releases.sh <sha>
#
# Run it again after any refusal, failure or interruption; it goes on from what is on disk.
#  1. Builds releases/<sha> while the old Aadi keeps running.
#  2. Refuses, touching nothing, while any old Aadi process runs. The old code (7bc7704)
#     can neither drain its writes nor report them, so nothing here ever stops it: the
#     owner stops it once, at a quiet moment (npm run phone:pause), as every deploy before
#     this layout did. Waiting for evidence it cannot give would need this very code on
#     the phone first.
#  3. Installs the release-aware boot script, copies every runtime file (checksums
#     compared) and moves aadi.db with the SQLite backup API (integrity and row counts).
#  4. The release checks a copy: it opens the database and refuses every unresolved write.
#  5. Starts the supervisor on releases/<sha>, then requires readiness and stability.
# Nothing here deletes or rewrites the old folder (beyond SQLite's own journal recovery
# and one MOVED-TO-RELEASE-LAYOUT.txt note), kills a process or rolls back.
set -u
HERE="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
. "$HERE/settings.sh"
TOOL="$HERE/deploy-tool.cjs"
OLD="${AADI_OLD_DIR:-$HOME/aadi-agent}"
BOOT_SCRIPT="${AADI_BOOT_SCRIPT:-$HOME/.termux/boot/start-aadi.sh}"
# The sha256 of the old aadi.db that shared/aadi.db was copied from.
MOVED_FROM="$AADI_DATA/.migrated-from"

say() { echo "$(now_iso) $*"; }
tool() { node "$TOOL" "$@"; }
refuse() {
  say "REFUSED: $*"
  exit 1
}

# Before the switch nothing has started: refuse. After it: hold, as a failed deploy does.
STARTED=0
SWITCHED=0
fail() {
  if [ "$SWITCHED" = 0 ]; then
    if [ "$STARTED" = 1 ]; then
      tool state-set "$AADI_DEPLOY_STATE" failed reason="$1" recovery="Nothing was started and the old folder is unchanged. Run the migration again."
    fi
    refuse "$1. The old folder is unchanged; nothing was started"
  fi
  printf 'migration failed at %s: %s\n' "$(now_iso)" "$1" > "$AADI_SUP/hold"
  tool state-set "$AADI_DEPLOY_STATE" failed reason="$1" \
    recovery="The supervisor is held (nothing restarts). Logs: $AADI_LOGS. Run the migration again to retry the start. The old folder $OLD is unchanged, but its database is now older than $AADI_DATA/aadi.db."
  say "FAILED: $1. The supervisor is held (nothing restarts). Logs: $AADI_LOGS/aadi.log and supervisor.log."
  say "Run the migration again to retry the start. Anything Aadi did since the start is only in $AADI_DATA/aadi.db."
  exit 1
}

# Runtime-file inventory (docs/DEPLOY.md). The database moves only through the backup
# API; everything else is copied byte for byte and its checksum compared.
#   .env, .env.bak*, .env.phone                         configuration (secrets)
#   google-credentials.json                             OAuth client
#   google-token.json, google-token-work.json           OAuth tokens (refreshed by Aadi)
#   .aadi-heartbeat                                     liveness (rewritten by Aadi)
#   .aadi-deploy-result.json, .aadi-merge.json, .aadi-pr.json   old /build deploy results
#   aadi.db (+ -journal)                                everything else, including the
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

# The release-aware boot script: a reboot starts the supervisor once ~/aadi/current
# exists, and no Aadi at all until then. Installed before the switch, so no reboot after
# it can start the old folder on its older database. Termux:Boot runs every file in the
# boot folder, so the backup and the temp file stay outside it (docs/DEPLOY.md, "Boot").
install_boot() {
  if [ -f "$BOOT_SCRIPT" ] && grep -q "scripts/phone/supervise.sh" "$BOOT_SCRIPT"; then
    return 0
  fi
  _boot_dir="$(dirname "$BOOT_SCRIPT")"
  _outside="$(dirname "$_boot_dir")"
  _backup="$_outside/boot-backups/migration-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p "$_boot_dir" "$_outside/boot-staging" || fail "could not create $_boot_dir"
  if [ -f "$BOOT_SCRIPT" ]; then
    mkdir -p "$_backup" && cp -p "$BOOT_SCRIPT" "$_backup/$(basename "$BOOT_SCRIPT")" || fail "could not back up $BOOT_SCRIPT"
  fi
  _staged="$_outside/boot-staging/$(basename "$BOOT_SCRIPT").incoming"
  cp "$REL/scripts/phone-boot.sh" "$_staged" && chmod 700 "$_staged" && mv -f "$_staged" "$BOOT_SCRIPT" ||
    fail "could not install the boot script $BOOT_SCRIPT"
  say "Installed the release-aware boot script at $BOOT_SCRIPT"
}

for cmd in git flock node npm tmux sha256sum tar sed df; do
  command -v "$cmd" >/dev/null 2>&1 || refuse "$cmd is not installed (pkg install $cmd)"
done
SHA="${1:-}"
case "$SHA" in
  *[!0-9a-f]*|"") refuse "usage: migrate-to-releases.sh <full 40-character sha>" ;;
esac
[ "${#SHA}" -eq 40 ] || refuse "usage: migrate-to-releases.sh <full 40-character sha>"
REL="$AADI_RELEASES/$SHA"
[ -d "$OLD" ] || refuse "the old folder $OLD does not exist"
[ -f "$OLD/aadi.db" ] || refuse "no database at $OLD/aadi.db"
mkdir -p "$AADI_DATA" "$AADI_RELEASES" "$AADI_LOGS" "$AADI_BACKUPS" "$AADI_SUP"
chmod 700 "$AADI_DATA"

# The deploy lock, for the whole run: no deploy can start meanwhile, and the Mac's
# follow (deploy.sh --follow) ends only when this run does.
exec 8>>"$AADI_DEPLOY_LOCK"
flock -n 8 || refuse "a deploy holds $AADI_DEPLOY_LOCK"
if [ ! -e "$AADI_CURRENT" ] && [ ! -L "$AADI_CURRENT" ]; then
  # Recorded from the start, with its log, so --status and the Mac's follow find it.
  tool state-new "$AADI_DEPLOY_STATE" migration "$SHA" log="${DEPLOY_LOG:-}" tools="$HERE"
  STARTED=1
fi

# 1. The build, while the old Aadi keeps running.
if [ ! -f "$REL/.aadi-release-built" ]; then
  ensure_space "$OLD/aadi.db"
  say "Building releases/$SHA (the running Aadi is untouched)"
  AADI_LOCK_OWNER=$$ sh "$HERE/deploy.sh" --build-only "$SHA" || fail "the build failed"
fi
[ -f "$REL/dist/index.js" ] || fail "releases/$SHA is not a complete build"

if [ -e "$AADI_CURRENT" ] || [ -L "$AADI_CURRENT" ]; then
  # Already switched: finish an interrupted or failed start of this same migration.
  if [ "$(readlink "$AADI_CURRENT")" != "releases/$SHA" ] || [ "$(tool state-get "$AADI_DEPLOY_STATE" kind)" != migration ]; then
    refuse "$AADI_CURRENT already exists: this phone is on the release layout. Deploy with: npm run deploy -- <sha>"
  fi
  if [ "$(tool state-get "$AADI_DEPLOY_STATE" state)" = stable ]; then
    say "Already migrated: $SHA runs from $AADI_CURRENT. Deploy with: npm run deploy -- <sha>"
    exit 0
  fi
  say "The migration to $SHA was switched but not proven ready; starting and checking it again"
  SWITCHED=1
else
  # 2. Nothing of the old layout may run: the owner stops it once.
  if ! found="$(tool old-aadi "$OLD" "$$" 2>&1)"; then
    fail "the old Aadi's processes cannot be listed ($found)"
  fi
  if [ -n "$found" ] || tmux has-session -t aadi 2>/dev/null; then
    fail "the old Aadi is still running ($(printf '%s' "${found:-tmux session aadi}" | tr '\n' ';')). Its code (7bc7704) cannot drain its writes or report them, so this script never stops it. Stop it yourself once, at a quiet moment (no message of yours being handled, no scheduled send or sequence step due in the next minutes): npm run phone:pause on the Mac, or tmux kill-session -t aadi here. Then run this again. The old Aadi was not touched"
  fi
  say "No old Aadi process runs"

  # 3. Boot script, runtime files and the database.
  install_boot
  say "Copying the runtime files from $OLD (originals kept)"
  for name in $(runtime_files); do
    copy_verified "$name" || fail "$name differs between $OLD and $AADI_DATA after copying"
  done
  ensure_space "$OLD/aadi.db"
  if [ -f "$AADI_DATA/aadi.db" ] && [ ! -e "$OLD/aadi.db-journal" ] && [ "$(cat "$MOVED_FROM" 2>/dev/null)" = "$(sum "$OLD/aadi.db")" ]; then
    say "The database was already moved from this exact old database; keeping that copy"
  else
    if [ -f "$AADI_DATA/aadi.db" ]; then
      # No release ever ran on it (there is no current): an older copy. Kept, not deleted.
      aside="$AADI_DATA/aadi.db.unused-$(date -u +%Y%m%dT%H%M%SZ)"
      mv "$AADI_DATA/aadi.db" "$aside" || fail "could not move the earlier copy $AADI_DATA/aadi.db aside"
      say "An earlier copy of the database, from an older state of $OLD/aadi.db, was moved aside to $aside"
    fi
    say "Moving the database with the SQLite backup API"
    rm -f "$AADI_DATA/aadi.db.migrating"
    if ! out="$(tool copy-db "$REL" "$OLD/aadi.db" "$AADI_DATA/aadi.db.migrating" 2>&1)"; then
      rm -f "$AADI_DATA/aadi.db.migrating"
      fail "the database copy did not match ($out)"
    fi
    sum "$OLD/aadi.db" > "$MOVED_FROM.tmp" && mv "$MOVED_FROM.tmp" "$MOVED_FROM" || fail "could not record $MOVED_FROM"
    mv "$AADI_DATA/aadi.db.migrating" "$AADI_DATA/aadi.db" || fail "could not put the copy in place"
    say "Database copied: $out"
  fi

  # 4. The release opens a copy and refuses every unresolved write it inherits.
  check_release "$REL" "$AADI_DATA/aadi.db"
  printf 'Moved to %s at %s. The live database is %s/aadi.db; this folder is kept unchanged as a fallback (aadi.db sha256 %s).\n' \
    "$AADI_HOME" "$(now_iso)" "$AADI_DATA" "$(cat "$MOVED_FROM")" > "$OLD/MOVED-TO-RELEASE-LAYOUT.txt"

  # 5. Switch.
  tool state-merge "$AADI_DEPLOY_STATE" unresolved_writes="${UNRESOLVED:-0}"
  ln -sfn "releases/$SHA" "$AADI_HOME/.current.tmp" && mv -T "$AADI_HOME/.current.tmp" "$AADI_CURRENT" ||
    fail "could not point $AADI_CURRENT at releases/$SHA"
  SWITCHED=1
  tool state-set "$AADI_DEPLOY_STATE" switched release="$REL"
fi

# Start, then the same readiness and stability as a deploy.
rm -f "$AADI_SUP/hold"
start_supervisor "$REL" || fail "$WHY"
say "Supervisor running; waiting up to ${READY_TIMEOUT_S}s for readiness"
await_ready
tool state-set "$AADI_DEPLOY_STATE" ready pid="$READY_PID"
await_stable
sh "$REL/scripts/write-version.sh" "$REL" "$SHA" || true
tool state-set "$AADI_DEPLOY_STATE" stable
say "Migrated: Aadi $SHA runs from $AADI_CURRENT (pid $READY_PID, stable for ${STABLE_WINDOW_S}s) with data in $AADI_DATA."
exit 0
