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
# - Tailscale reconnect loops are classified from /proc/<pid>/cmdline before the log is
#   moved (docs/DEPLOY.md, "Reconnect loops"): legacy loops (`sh -c "...LOG=<path>..."`,
#   wherever <path> points) and managed loops that do not hold the live
#   ~/.termux/tailscale-reconnect.lock are obsolete; each gets SIGTERM (never SIGKILL)
#   and must be verified gone. A managed loop holding that lock is kept. A process of ours
#   whose cmdline or fds cannot be read, a loop of any other shape, any other process that
#   names the boot folder, or a loop that does not stop, refuses the install. Unreadable
#   is never taken as gone.
# - The target is replaced by one rename, so a reboot sees the whole old file or the whole
#   new one, and is backed up first only when its content differs. A repeat run changes
#   nothing. Afterwards it verifies the installed file's sha256 and that it is alone, then
#   (on Termux) runs `start-aadi.sh --reconnect-loop` and checks that exactly one managed
#   loop holding the lock runs and no obsolete one does.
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
TS_LOCK="$PARENT/tailscale-reconnect.lock"
SOH="$(printf '\001')"

# The canonical path of $1 (its folder resolved), as /proc/<pid>/fd links show it.
canonical() {
  printf '%s/%s\n' "$(cd "$(dirname "$1")" 2>/dev/null && pwd -P)" "$(basename "$1")"
}

# Reads /proc/<pid>/cmdline into ARGV, each NUL as SOH. 0: read (empty for a zombie or
# a kernel thread). 1: the process is gone. 2: it exists but its cmdline cannot be read.
proc_read() {
  ARGV=""
  [ -e "/proc/$1" ] || return 1
  if ARGV="$(tr '\000' "$SOH" 2>/dev/null < "/proc/$1/cmdline")"; then
    return 0
  fi
  [ -e "/proc/$1" ] || return 1
  return 2
}

# Sets PPID_OF from /proc/<pid>/stat (the field after the parenthesised name).
ppid_of() {
  PPID_OF=""
  _stat=""
  read -r _stat 2>/dev/null < "/proc/$1/stat" || return 1
  _after="${_stat##*") "}"
  # shellcheck disable=SC2086
  set -- $_after
  PPID_OF="${2:-}"
}

# 0: an fd of process $1 is open on the live file $2 (a replaced or deleted lock file
# does not count). 1: none. 2: its fds cannot be read.
holds_fd_on() {
  [ -r "/proc/$1/fd" ] && [ -x "/proc/$1/fd" ] || return 2
  for _fd in "/proc/$1/fd/"*; do
    [ "$(readlink "$_fd" 2>/dev/null)" = "$2" ] && return 0
  done
  return 1
}

# The loop that boot scripts before the release layout started: it assigns LOG="<path>"
# and appends to that path every 10 minutes. Any <path>: the HOME it was started with may
# be written differently, or the file may have been elsewhere.
legacy_script() {
  case "$1" in *'LOG="'*) ;; *) return 1 ;; esac
  case "$1" in *"while true; do"*) ;; *) return 1 ;; esac
  case "$1" in *"sleep 600"*) ;; *) return 1 ;; esac
  case "$1" in *"CONNECT_VPN loop"*) ;; *) return 1 ;; esac
  case "$1" in *"com.tailscale.ipn.CONNECT_VPN"*) ;; *) return 1 ;; esac
}

# The loop scripts/phone-boot.sh starts (every version of it in this repository).
managed_script() {
  case "$1" in *'LOG="'*) return 1 ;; esac
  case "$1" in *"tailscale-loop["*) ;; *) return 1 ;; esac
  case "$1" in *"while true; do"*) ;; *) return 1 ;; esac
  case "$1" in *"sleep 600"*) ;; *) return 1 ;; esac
  case "$1" in *"com.tailscale.ipn.CONNECT_VPN"*) ;; *) return 1 ;; esac
}

# Sets KIND for the argv in $1:
#   none     not a reconnect loop and does not name the boot folder
#   legacy   (sh, -c, legacy script)
#   managed  (sh, -c, managed script)
#   wrapper  (flock ..., sh, -c, managed script): the flock that runs a managed loop
#   unknown  a reconnect loop of any other shape (another launcher, other arguments, a
#            changed script), or anything else that names the boot folder
classify() {
  KIND=none
  _named=0
  _loop=0
  case "$1" in *"$BOOT/"*|*"/.termux/boot/"*) _named=1 ;; esac
  case "$1" in
    *com.tailscale.ipn.CONNECT_VPN*)
      case "$1" in *"while true"*|*"sleep 600"*) _loop=1 ;; esac ;;
  esac
  if [ "$_loop" = 0 ]; then
    if [ "$_named" = 1 ]; then KIND=unknown; fi
    return 0
  fi
  KIND=unknown
  _argv0="${1%%"$SOH"*}"
  _rest="${1#*"$SOH"}"
  case "$_argv0" in
    sh|*/sh)
      case "$_rest" in "-c$SOH"*) ;; *) return 0 ;; esac
      _script="${_rest#"-c$SOH"}"
      _shape=loop ;;
    flock|*/flock)
      case "$_rest" in *"${SOH}sh${SOH}-c${SOH}"*) ;; *) return 0 ;; esac
      _script="${_rest#*"${SOH}sh${SOH}-c${SOH}"}"
      _shape=wrapper ;;
    *) return 0 ;;
  esac
  _script="${_script%"$SOH"}"
  case "$_script" in *"$SOH"*) return 0 ;; esac
  if [ "$_shape" = loop ] && legacy_script "$_script"; then
    KIND=legacy
  elif managed_script "$_script"; then
    if [ "$_shape" = loop ]; then KIND=managed; else KIND=wrapper; fi
  fi
}

describe() {
  printf '%s' "$ARGV" | tr "$SOH" ' ' | tr '\n' ' ' | cut -c1-160
}

# Classifies every process. Sets:
#   OBSOLETE    "pid:kind ..." legacy loops, and managed loops or wrappers that do not
#               hold the live lock (the lock file was replaced, or another lock was used)
#   KEPT_ROOTS  managed loops holding the live lock, without their own subshells (a
#               loop's command substitutions run as copies of it for a moment)
#   UNSURE      one line per process it cannot classify, which refuses the install
scan_processes() {
  OBSOLETE=""
  UNSURE=""
  KEPT_ROOTS=""
  _locked=""
  for _dir in /proc/[0-9]*; do
    _pid="${_dir#/proc/}"
    [ "$_pid" = "$$" ] && continue
    proc_read "$_pid"
    case $? in
      1) continue ;;
      2)
        if [ -O "$_dir" ]; then
          UNSURE="$UNSURE
  pid $_pid: one of ours, but its cmdline cannot be read"
        fi
        continue ;;
    esac
    [ -n "$ARGV" ] || continue
    classify "$ARGV"
    case "$KIND" in
      none) ;;
      legacy) OBSOLETE="$OBSOLETE $_pid:legacy" ;;
      managed|wrapper)
        holds_fd_on "$_pid" "$TS_LOCK_LIVE"
        case $? in
          0)
            if [ "$KIND" = managed ]; then
              ppid_of "$_pid"
              _locked="$_locked $_pid:${PPID_OF:-?}"
            fi ;;
          1) OBSOLETE="$OBSOLETE $_pid:$KIND" ;;
          *) UNSURE="$UNSURE
  pid $_pid: a managed reconnect $KIND whose fds cannot be read, so whether it holds $TS_LOCK_LIVE is unknown" ;;
        esac ;;
      *) UNSURE="$UNSURE
  pid $_pid: $(describe)" ;;
    esac
  done
  for _entry in $_locked; do
    _ppid="${_entry#*:}"
    case " $_locked " in
      *" $_ppid:"*) ;;
      *) KEPT_ROOTS="$KEPT_ROOTS ${_entry%%:*}" ;;
    esac
  done
  set -- $KEPT_ROOTS
  if [ "$#" -gt 1 ]; then
    UNSURE="$UNSURE
  managed loops$KEPT_ROOTS all hold $TS_LOCK_LIVE open, so which one owns the lock cannot be established"
  fi
}

# 0: process $1 is still the obsolete $2 it was. 1: gone (no /proc entry, or a zombie),
# reused by something else, or now a managed loop holding the live lock. 2: it exists
# but cannot be read, which never counts as gone.
still_obsolete() {
  proc_read "$1"
  case $? in
    1) return 1 ;;
    2) return 2 ;;
  esac
  [ -n "$ARGV" ] || return 1
  classify "$ARGV"
  [ "$KIND" = "$2" ] || return 1
  if [ "$KIND" != legacy ]; then
    holds_fd_on "$1" "$TS_LOCK_LIVE"
    case $? in
      0) return 1 ;;
      2) return 2 ;;
    esac
  fi
  return 0
}

# Any boot file or leftover that could have started a legacy loop.
legacy_traces() {
  [ -e "$LEGACY_LOG" ] && return 0
  for _f in "$BOOT"/* "$BOOT"/.[!.]* "$BOOT"/..?*; do
    [ -f "$_f" ] && grep -q "tailscale-am.log" "$_f" 2>/dev/null && return 0
  done
  return 1
}

# Stops every obsolete reconnect loop and verifies it is gone, before anything in BOOT
# changes. Signals nothing unless every process could be classified.
stop_obsolete_loops() {
  if [ ! -r "/proc/$$/cmdline" ]; then
    if [ -x "$TERMUX_AM" ]; then
      refuse "/proc cannot be read, so running reconnect loops cannot be identified"
    fi
    if legacy_traces; then
      refuse "the boot folder shows legacy reconnect-loop traces and /proc cannot be read, so a running loop could not be identified"
    fi
    echo "Not Termux ($TERMUX_AM is missing) and no /proc: no reconnect loop can run here."
    return 0
  fi
  scan_processes
  if [ -n "$UNSURE" ]; then
    refuse "these processes could not be classified, so nothing was signalled:$UNSURE
Let them finish (the boot script runs for about a minute after boot) or stop them yourself, then run the install again"
  fi
  if [ -z "$OBSOLETE" ]; then
    echo "No obsolete reconnect loop runs.${KEPT_ROOTS:+ The managed loop (pid$KEPT_ROOTS) holds the lock and is kept.}"
    return 0
  fi
  for _entry in $OBSOLETE; do
    _pid="${_entry%%:*}"
    _kind="${_entry#*:}"
    still_obsolete "$_pid" "$_kind"
    if [ $? = 0 ]; then
      kill -TERM "$_pid" 2>/dev/null
      echo "Sent SIGTERM to obsolete reconnect $_kind pid $_pid"
    fi
  done
  _i=0
  while :; do
    _left=""
    for _entry in $OBSOLETE; do
      still_obsolete "${_entry%%:*}" "${_entry#*:}"
      if [ $? != 1 ]; then _left="$_left $_entry"; fi
    done
    [ -z "$_left" ] && break
    if [ "$_i" -ge 10 ]; then
      refuse "obsolete reconnect loop(s)$_left still run, or cannot be confirmed gone, 10 s after SIGTERM (SIGKILL is never sent; a stopped process, for one, cannot act on SIGTERM)"
    fi
    sleep 1
    _i=$((_i + 1))
  done
  _stopped="$OBSOLETE"
  scan_processes
  if [ -n "$OBSOLETE" ] || [ -n "$UNSURE" ]; then
    refuse "after stopping the obsolete loops, these remain or appeared:${OBSOLETE}${UNSURE}"
  fi
  echo "Stopped and verified gone:$_stopped. A loop's sleep child, if any, ends on its own within 10 minutes and writes nothing."
}

for cmd in flock sha256sum mktemp df awk readlink; do
  command -v "$cmd" >/dev/null 2>&1 || refuse "$cmd is not installed"
done
[ -f "$SRC" ] && [ -r "$SRC" ] || refuse "the source $SRC is not a readable file"
if [ -d "$TARGET" ] && [ ! -L "$TARGET" ]; then
  refuse "$TARGET is a directory"
fi
mkdir -p "$BOOT" "$STAGING" || refuse "could not create $BOOT or $STAGING"
chmod 700 "$STAGING" || refuse "could not restrict $STAGING"
TS_LOCK_LIVE="$(canonical "$TS_LOCK")"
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
stop_obsolete_loops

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

# Exactly one managed reconnect loop, also after obsolete loops were stopped and on every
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
if [ -n "$UNSURE" ] || [ -n "$OBSOLETE" ]; then
  fail "after starting the managed loop these processes are obsolete or could not be classified:${OBSOLETE}${UNSURE}"
fi
set -- $KEPT_ROOTS
if [ "$#" != 1 ]; then
  fail "expected exactly one managed loop holding $TS_LOCK_LIVE, found $#"
fi
echo "Reconnect: exactly one managed loop (pid$KEPT_ROOTS) holds $TS_LOCK_LIVE; no obsolete loop runs."
