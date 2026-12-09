#!/bin/sh
# Installs a boot script as the only file in the Termux:Boot folder (docs/DEPLOY.md, "Boot").
# Run on the phone by npm run phone:install-boot (scripts/phone-install-boot.sh) and by
# migrate-to-releases.sh:
#   install-boot.sh <source file> <its sha256> [--move-unknown]
# The target is AADI_BOOT_SCRIPT (default ~/.termux/boot/start-aadi.sh).
#
# - Termux:Boot runs every regular file in the boot folder and sets the execute bit on any
#   file without it, so nothing but the target may live there. Staging, the lock and the
#   backups are its siblings: boot-staging/ and boot-backups/<time>.<random>/.
# - One install at a time: an exclusive flock on boot-staging/install.lock. Each run
#   stages into its own mktemp file, so concurrent or interrupted runs never share one.
# - Before anything changes it checks the staged copy (sha256, sh -n, no ~/aadi-agent
#   start), that staging and the boot folder are one filesystem, and every entry in the
#   boot folder. Leftovers of earlier installs (<target>.*, tailscale-am.log) are moved to
#   the backup folder; any other entry refuses the install unless --move-unknown.
# - Legacy reconnect loops (the `nohup sh -c "...LOG=<boot>/tailscale-am.log..."` that boot
#   scripts before the release layout started, once per boot file) re-create
#   tailscale-am.log in the boot folder every 10 minutes. Before the log is moved, each
#   loop is identified from /proc/<pid>/cmdline by its exact argv shape and content, sent
#   SIGTERM (never SIGKILL), and verified gone. Any other process that names the boot
#   folder, a loop that does not stop within 10 s, or no readable /proc while the boot
#   folder shows legacy traces, refuses the install. Nothing else is signalled.
# - The target is replaced by one rename, so a reboot sees the whole old file or the whole
#   new one, and is backed up first only when its content differs. A repeat run changes
#   nothing. Afterwards it verifies the installed file's sha256 and that it is alone, then
#   (on Termux) runs `start-aadi.sh --reconnect-loop` so exactly one managed reconnect
#   loop runs: started if none holds its lock, left alone if one does.
set -u

usage() {
  echo "usage: install-boot.sh <source file> <sha256> [--move-unknown]" >&2
  exit 2
}

SRC="${1:-}"
SUM="${2:-}"
MOVE_UNKNOWN=0
case "${3:-}" in
  "") ;;
  --move-unknown) MOVE_UNKNOWN=1 ;;
  *) usage ;;
esac
[ -n "$SRC" ] || usage
case "$SUM" in
  *[!0-9a-f]*|"") usage ;;
esac
[ "${#SUM}" -eq 64 ] || usage

TARGET="${AADI_BOOT_SCRIPT:-$HOME/.termux/boot/start-aadi.sh}"
NAME="$(basename "$TARGET")"
BOOT="$(dirname "$TARGET")"
PARENT="$(dirname "$BOOT")"
STAGING="$PARENT/boot-staging"
BACKUPS="$PARENT/boot-backups"
LOCK="$STAGING/install.lock"
STAGED=""
BACKUP=""
CHANGED=0

cleanup() {
  if [ -n "$STAGED" ]; then rm -f "$STAGED"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

refuse() {
  echo "REFUSED: $*. Nothing in $BOOT was changed."
  exit 1
}
fail() {
  echo "FAILED: $*.${BACKUP:+ Everything moved or replaced so far is in $BACKUP.} Fix the cause and run the install again."
  exit 1
}
sum_of() {
  sha256sum "$1" | cut -d' ' -f1
}
filesystem_of() {
  df -P "$1" 2>/dev/null | awk 'NR == 2 { print $1 " " $6 }'
}

TERMUX_AM="/data/data/com.termux/files/usr/bin/am"
LEGACY_LOG="$BOOT/tailscale-am.log"
SOH="$(printf '\001')"

# A process's argv with each NUL turned into SOH (so the shell can hold it). Fails when
# the process is gone or unreadable; a zombie or kernel thread gives an empty string.
proc_argv() {
  tr '\000' "$SOH" 2>/dev/null < "/proc/$1/cmdline"
}

# The legacy loop exactly: argv is (sh, -c, script), and the script assigns
# LOG="<boot>/tailscale-am.log" and loops sleep 600 / CONNECT_VPN.
is_legacy_loop() {
  _argv0="${1%%"$SOH"*}"
  case "$_argv0" in sh|*/sh) ;; *) return 1 ;; esac
  _rest="${1#*"$SOH"}"
  case "$_rest" in "-c$SOH"*) ;; *) return 1 ;; esac
  _script="${_rest#"-c$SOH"}"
  _script="${_script%"$SOH"}"
  case "$_script" in *"$SOH"*) return 1 ;; esac
  case "$_script" in *"LOG=\"$LEGACY_LOG\""*) ;; *) return 1 ;; esac
  case "$_script" in *"while true; do"*) ;; *) return 1 ;; esac
  case "$_script" in *"sleep 600"*) ;; *) return 1 ;; esac
  case "$_script" in *"CONNECT_VPN loop"*) ;; *) return 1 ;; esac
  case "$_script" in *"com.tailscale.ipn.CONNECT_VPN"*) ;; *) return 1 ;; esac
  return 0
}

legacy_alive() {
  _a="$(proc_argv "$1")" || return 1
  [ -n "$_a" ] && is_legacy_loop "$_a"
}

# Sets LEGACY_PIDS (exact legacy loops) and SUSPECTS (any other process whose argv names
# the boot folder, which this script cannot classify, so it refuses).
scan_processes() {
  LEGACY_PIDS=""
  SUSPECTS=""
  for _dir in /proc/[0-9]*; do
    _pid="${_dir#/proc/}"
    [ "$_pid" = "$$" ] && continue
    _a="$(proc_argv "$_pid")" || continue
    [ -n "$_a" ] || continue
    if is_legacy_loop "$_a"; then
      LEGACY_PIDS="$LEGACY_PIDS $_pid"
    else
      case "$_a" in
        *"$BOOT/"*|*"/.termux/boot/"*)
          SUSPECTS="$SUSPECTS
  pid $_pid: $(printf '%s' "$_a" | tr "$SOH" ' ' | tr '\n' ' ' | cut -c1-160)" ;;
      esac
    fi
  done
}

# Any boot file or leftover that could have started a legacy loop.
legacy_traces() {
  [ -e "$LEGACY_LOG" ] && return 0
  for _f in "$BOOT"/* "$BOOT"/.[!.]* "$BOOT"/..?*; do
    [ -f "$_f" ] && grep -q "tailscale-am.log" "$_f" 2>/dev/null && return 0
  done
  return 1
}

# Stops every legacy loop and verifies it is gone, before anything in BOOT changes.
stop_legacy_loops() {
  if [ ! -r "/proc/$$/cmdline" ]; then
    if legacy_traces; then
      refuse "the boot folder shows legacy reconnect-loop traces but processes cannot be listed (/proc is unreadable), so a running legacy loop could not be identified"
    fi
    echo "No /proc to scan and no legacy reconnect-loop traces in $BOOT."
    return 0
  fi
  scan_processes
  if [ -n "$SUSPECTS" ]; then
    refuse "these processes name the boot folder and are not a recognised legacy reconnect loop, so they were not touched:$SUSPECTS
Let them finish (the boot script runs for about a minute after boot) or stop them yourself, then run the install again"
  fi
  if [ -z "$LEGACY_PIDS" ]; then
    echo "No legacy reconnect loop is running."
    return 0
  fi
  for _pid in $LEGACY_PIDS; do
    if legacy_alive "$_pid"; then
      kill -TERM "$_pid" 2>/dev/null
      echo "Sent SIGTERM to legacy reconnect loop pid $_pid (writes $LEGACY_LOG)"
    fi
  done
  _i=0
  while :; do
    _left=""
    for _pid in $LEGACY_PIDS; do
      if legacy_alive "$_pid"; then _left="$_left $_pid"; fi
    done
    [ -z "$_left" ] && break
    if [ "$_i" -ge 10 ]; then
      refuse "legacy reconnect loop(s)$_left still run 10 s after SIGTERM (SIGKILL is never sent; a stopped process, for one, cannot act on SIGTERM). They keep writing $LEGACY_LOG"
    fi
    sleep 1
    _i=$((_i + 1))
  done
  _stopped="$LEGACY_PIDS"
  scan_processes
  if [ -n "$LEGACY_PIDS" ] || [ -n "$SUSPECTS" ]; then
    refuse "a legacy reconnect loop or another process naming the boot folder appeared while stopping the old ones (${LEGACY_PIDS# }$SUSPECTS)"
  fi
  echo "Stopped and verified gone: legacy reconnect loop(s)$_stopped. Their sleep child, if any, ends on its own within 10 minutes and writes nothing."
}

for cmd in flock sha256sum mktemp df awk; do
  command -v "$cmd" >/dev/null 2>&1 || refuse "$cmd is not installed"
done
[ -f "$SRC" ] && [ -r "$SRC" ] || refuse "the source $SRC is not a readable file"
if [ -d "$TARGET" ] && [ ! -L "$TARGET" ]; then
  refuse "$TARGET is a directory"
fi
mkdir -p "$BOOT" "$STAGING" || refuse "could not create $BOOT or $STAGING"
chmod 700 "$STAGING" || refuse "could not restrict $STAGING"
fs_boot="$(filesystem_of "$BOOT")"
fs_staging="$(filesystem_of "$STAGING")"
if [ -z "$fs_boot" ] || [ "$fs_boot" != "$fs_staging" ]; then
  refuse "$STAGING and $BOOT are not on one filesystem ('$fs_staging' vs '$fs_boot'), so the final rename would not be atomic"
fi

exec 5>>"$LOCK" || refuse "could not open $LOCK"
flock -w 30 5 || refuse "another boot install still holds $LOCK after 30s"

STAGED="$(mktemp "$STAGING/$NAME.XXXXXX")" || refuse "could not create a staging file in $STAGING"
cp "$SRC" "$STAGED" || refuse "could not copy $SRC to $STAGED (disk full?)"
[ "$(sum_of "$STAGED")" = "$SUM" ] || refuse "the staged copy of $SRC does not have the expected sha256 $SUM"
sh -n "$STAGED" || refuse "the boot script has a shell syntax error"
if grep -Eq 'cd[[:space:]]+(~|\$HOME)/aadi-agent|npm start' "$STAGED"; then
  refuse "the boot script still starts the old ~/aadi-agent folder"
fi
chmod 700 "$STAGED" || refuse "could not set the mode of $STAGED"

# Every entry Termux:Boot could run, dotfiles included, other than the target itself.
obsolete=""
unknown=""
for path in "$BOOT"/* "$BOOT"/.[!.]* "$BOOT"/..?*; do
  [ -e "$path" ] || [ -L "$path" ] || continue
  entry="$(basename "$path")"
  case "$entry" in
    "$NAME") ;;
    "$NAME".*|tailscale-am.log) obsolete="$obsolete$entry
" ;;
    *) unknown="$unknown$entry
" ;;
  esac
done
if [ -n "$unknown" ] && [ "$MOVE_UNKNOWN" != 1 ]; then
  refuse "$BOOT holds entries this installer does not know ($(printf '%s' "$unknown" | tr '\n' ' ' | sed 's/ $//')), and Termux:Boot would run every one at boot. Move them out yourself, or run npm run phone:install-boot -- --move-unknown to move them into $BACKUPS"
fi

# Must come before tailscale-am.log is moved: a live legacy loop would re-create it here.
stop_legacy_loops

backup_dir() {
  [ -z "$BACKUP" ] || return 0
  mkdir -p "$BACKUPS" && chmod 700 "$BACKUPS" || fail "could not create $BACKUPS"
  BACKUP="$(mktemp -d "$BACKUPS/$(date -u +%Y%m%dT%H%M%SZ).XXXXXX")" || fail "could not create a backup folder in $BACKUPS"
}

leftovers="$obsolete"
if [ "$MOVE_UNKNOWN" = 1 ]; then
  leftovers="$leftovers$unknown"
fi
if [ -n "$leftovers" ]; then
  backup_dir
  set -f
  old_ifs="$IFS"
  IFS='
'
  for entry in $leftovers; do
    mv "$BOOT/$entry" "$BACKUP/$entry" || fail "could not move $BOOT/$entry out of the boot folder"
    echo "Moved $BOOT/$entry -> $BACKUP/$entry"
    CHANGED=1
  done
  IFS="$old_ifs"
  set +f
fi

if [ -f "$TARGET" ] && [ ! -L "$TARGET" ] && [ "$(sum_of "$TARGET")" = "$SUM" ]; then
  chmod 700 "$TARGET" || fail "could not set the mode of $TARGET"
  echo "$TARGET is already this version (sha256 $SUM); not replaced."
else
  if [ -e "$TARGET" ] || [ -L "$TARGET" ]; then
    backup_dir
    cp -P -p "$TARGET" "$BACKUP/$NAME" || fail "could not back up $TARGET; it was not replaced"
    echo "Backed up $TARGET -> $BACKUP/$NAME"
  fi
  sync
  mv -f "$STAGED" "$TARGET" || fail "could not rename $STAGED to $TARGET; the old $NAME is unchanged"
  STAGED=""
  sync
  CHANGED=1
  echo "Installed $TARGET (sha256 $SUM)"
fi

if [ ! -f "$TARGET" ] || [ -L "$TARGET" ] || [ "$(sum_of "$TARGET")" != "$SUM" ]; then
  fail "$TARGET is not the expected regular file with sha256 $SUM after the install"
fi
entries="$(ls -A "$BOOT")" || fail "could not list $BOOT"
if [ "$entries" != "$NAME" ]; then
  fail "$BOOT should hold only $NAME but holds: $(printf '%s' "$entries" | tr '\n' ' ')"
fi
[ "$CHANGED" = 1 ] || echo "Nothing changed."
echo "Verified: $BOOT holds only $NAME, sha256 $SUM."

# Exactly one managed reconnect loop, also after legacy loops were stopped and on every
# repeat install: the verified script starts one only if none holds its lock. Our lock
# (fd 5) and a caller's (the migration's deploy lock, fd 8) must not reach that loop.
if [ ! -x "$TERMUX_AM" ]; then
  echo "Not on Termux ($TERMUX_AM is missing): no reconnect loop to manage here."
  exit 0
fi
grep -q -- "--reconnect-loop" "$TARGET" ||
  fail "the installed $NAME has no --reconnect-loop mode, so the managed reconnect loop was not checked"
if ! sh "$TARGET" --reconnect-loop 4>&- 5>&- 6>&- 7>&- 8>&- 9>&-; then
  echo "FAILED: $TARGET is installed and verified, but the managed Tailscale reconnect loop is not running (see above). Run the install again; the next boot also starts it."
  exit 1
fi
scan_processes
if [ -n "$LEGACY_PIDS" ]; then
  fail "a legacy reconnect loop runs again (pid${LEGACY_PIDS})"
fi
echo "Reconnect: one managed loop runs (it holds ~/.termux/tailscale-reconnect.lock); no legacy loop runs."
