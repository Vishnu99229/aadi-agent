#!/data/data/com.termux/files/usr/bin/sh
# Termux:Boot entry point, installed as ~/.termux/boot/start-aadi.sh by
# npm run phone:install-boot (docs/DEPLOY.md, "Boot"). It must stay the only file in
# ~/.termux/boot/: Termux:Boot runs every regular file there, and sets the execute bit on
# any file that lacks it first.
#
#   start-aadi.sh                   boot: wake lock, sshd, Tailscale, reconnect loop, supervisor
#   start-aadi.sh --reconnect-loop  only make sure the one managed reconnect loop runs
#                                   (the installer runs this after stopping obsolete loops)
#
# Logging is best effort and separate from the services: this script's own status lines
# go to ~/.termux/boot-logs/boot.log, else stderr, else /dev/null (fd 3). No service gets
# fd 3 or the log as its output: each runs with stdin from /dev/null, fd 3 closed and its
# output either captured into a variable (short-lived commands) or sent to /dev/null
# (daemons), so a log that cannot be written changes nothing about what starts, and no
# long-lived process keeps the log open. Each result is checked and logged as it is; the
# exit status is non-zero when any service did not start or could not be verified.
#
# sshd and Tailscale come first and never depend on Aadi, so the phone stays reachable when
# Aadi cannot start. There is no fallback to the old ~/aadi-agent folder: its database is
# older than ~/aadi/shared/aadi.db, so starting it would be worse than starting nothing.
set -u
trap '' PIPE

MODE="${1:-boot}"
case "$MODE" in
  boot|--reconnect-loop) ;;
  *) echo "usage: start-aadi.sh [--reconnect-loop]" >&2; exit 2 ;;
esac

LOG_DIR="$HOME/.termux/boot-logs"
LOG="$LOG_DIR/boot.log"
LOG_KIND=none
TS_LOCK="$HOME/.termux/tailscale-reconnect.lock"
AM="/data/data/com.termux/files/usr/bin/am"
CURRENT="$HOME/aadi/current"
SUPERVISOR="$CURRENT/scripts/phone/supervise.sh"
SUP_DIR="$HOME/aadi/shared/supervisor"
SOH="$(printf '\001')"
MAIN_RAN=0
STATUS=0

log() {
  _line="$(date -u +%Y-%m-%dT%H:%M:%SZ) boot[$$]: $*"
  echo "$_line" 2>/dev/null >&3
  if [ "$MODE" != boot ]; then echo "$_line" 2>/dev/null; fi
  return 0
}

# The first line of a command's captured output, for the log.
first_line() {
  printf '%s\n' "$1" | head -n 1
}

# Creates the log folder, rotates boot.log once past 1 MB, and checks it can be opened.
# Any failure only means logging falls back; rotation failing just keeps appending.
log_file_usable() {
  mkdir -p "$LOG_DIR" 2>/dev/null || return 1
  _size="$(wc -c 2>/dev/null < "$LOG" | tr -d ' ')"
  case "$_size" in
    *[!0-9]*|"") ;;
    *) if [ "$_size" -gt 1048576 ]; then mv -f "$LOG" "$LOG.1" 2>/dev/null; fi ;;
  esac
  (: 2>/dev/null >> "$LOG") 2>/dev/null
}

# 0: a process named $1 runs. 1: none, and every process of ours was readable.
# 2: cannot tell (no /proc, or one of our processes could not be read).
process_named() {
  [ -r /proc/self/comm ] || return 2
  _unreadable=0
  for _comm in /proc/[0-9]*/comm; do
    _name=""
    if read -r _name 2>/dev/null < "$_comm"; then
      [ "$_name" = "$1" ] && return 0
    elif [ -O "${_comm%/comm}" ]; then
      _unreadable=1
    fi
  done
  [ "$_unreadable" = 0 ] && return 1
  return 2
}

# 0: an fd of process $1 is open on file $2 (the live file, not a deleted one).
# 1: none. 2: its fds cannot be read.
holds_fd_on() {
  [ -r "/proc/$1/fd" ] && [ -x "/proc/$1/fd" ] || return 2
  for _fd in "/proc/$1/fd/"*; do
    [ "$(readlink "$_fd" 2>/dev/null)" = "$2" ] && return 0
  done
  return 1
}

# The canonical path of $1 (its folder resolved), as /proc/<pid>/fd links show it.
canonical() {
  printf '%s/%s\n' "$(cd "$(dirname "$1")" 2>/dev/null && pwd -P)" "$(basename "$1")"
}

# 0 while some process holds TS_LOCK, the managed loop's lock for its whole life.
reconnect_loop_running() {
  flock -n -E 75 "$TS_LOCK" true </dev/null >/dev/null 2>&1 3>&-
  [ $? = 75 ]
}

# The managed loop. It opens the log by path only for each line it writes and rotates it
# past 1 MB, so it never keeps a log file (rotated or not) open, and a log it cannot
# write only loses that line. am's output is captured, never sent to the log directly.
LOOP_SCRIPT='
while true; do
  sleep 600
  out="$("$AM" broadcast --user 0 -n com.tailscale.ipn/.IPNReceiver -a com.tailscale.ipn.CONNECT_VPN 2>&1 </dev/null)"
  rc=$?
  if [ "$LOG" != /dev/null ]; then
    size="$(wc -c 2>/dev/null < "$LOG" | tr -d " ")"
    case "$size" in
      ""|*[!0-9]*) ;;
      *) if [ "$size" -gt 1048576 ]; then mv -f "$LOG" "$LOG.1" 2>/dev/null; fi ;;
    esac
  fi
  if [ "$rc" = 0 ]; then
    echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) tailscale-loop[$$]: CONNECT_VPN sent" 2>/dev/null >> "$LOG"
  else
    echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) tailscale-loop[$$]: CONNECT_VPN FAILED (exit $rc): $(printf "%s\n" "$out" | head -n 1)" 2>/dev/null >> "$LOG"
  fi
done'

# Exactly one managed loop re-sends CONNECT_VPN every 10 minutes: it holds TS_LOCK (outside
# the log folder) for its whole life, and a second start waits 5 s for the lock and exits.
# It gets no inherited descriptor beyond /dev/null: not fd 3, not a caller's lock (4-9).
start_reconnect_loop() {
  if ! command -v flock >/dev/null 2>&1; then
    log "Tailscale reconnect loop: FAILED: flock is not installed (pkg install util-linux)"
    return 1
  fi
  if ! (: 2>/dev/null >> "$TS_LOCK") 2>/dev/null; then
    log "Tailscale reconnect loop: FAILED: cannot open $TS_LOCK"
    return 1
  fi
  if reconnect_loop_running; then
    log "Tailscale reconnect loop: already running (a process holds $TS_LOCK)"
    return 0
  fi
  _loop_log=/dev/null
  if [ "$LOG_KIND" = file ]; then _loop_log="$LOG"; fi
  AM="$AM" LOG="$_loop_log" nohup flock -w 5 "$TS_LOCK" sh -c "$LOOP_SCRIPT" \
    </dev/null >/dev/null 2>&1 3>&- 4>&- 5>&- 6>&- 7>&- 8>&- 9>&- &
  _i=0
  while [ "$_i" -lt 10 ]; do
    sleep 1
    if reconnect_loop_running; then
      log "Tailscale reconnect loop: started (holds $TS_LOCK)"
      return 0
    fi
    _i=$((_i + 1))
  done
  log "Tailscale reconnect loop: FAILED: nothing holds $TS_LOCK 10 s after starting it"
  return 1
}

# Verifies the supervisor by identity, lock ownership and stopped state. Sets SUP_PID and
# SUP_WHY. 0: verified running. 1: not running (SUP_WHY says why). 2: cannot verify
# (its /proc entries are unreadable), which is never taken as running or as gone.
supervisor_state() {
  SUP_PID=""
  SUP_WHY=""
  if [ -f "$SUP_DIR/stopped" ]; then
    SUP_WHY="stopped: $(head -n 1 "$SUP_DIR/stopped" 2>/dev/null)"
    return 1
  fi
  if ! read -r _pid 2>/dev/null < "$SUP_DIR/supervisor.pid"; then
    SUP_WHY="no $SUP_DIR/supervisor.pid"
    return 1
  fi
  case "$_pid" in *[!0-9]*|"") SUP_WHY="supervisor.pid holds no pid"; return 1 ;; esac
  if [ ! -e "/proc/$_pid" ] && ! kill -0 "$_pid" 2>/dev/null; then
    SUP_WHY="pid $_pid from supervisor.pid is not running"
    return 1
  fi
  if ! _argv="$(tr '\000' "$SOH" 2>/dev/null < "/proc/$_pid/cmdline")"; then
    SUP_WHY="cannot read /proc/$_pid/cmdline to confirm pid $_pid is the supervisor"
    return 2
  fi
  case "$_argv" in
    "sh$SOH"*"/scripts/phone/supervise.sh$SOH"|*"/sh$SOH"*"/scripts/phone/supervise.sh$SOH") ;;
    *) SUP_WHY="pid $_pid is not supervise.sh (stale supervisor.pid)"; return 1 ;;
  esac
  case "${_argv#*"$SOH"}" in *"$SOH"*"$SOH"*) SUP_WHY="pid $_pid has unexpected arguments"; return 1 ;; esac
  flock -n -E 75 "$SUP_DIR/supervisor.lock" true </dev/null >/dev/null 2>&1 3>&-
  if [ $? != 75 ]; then
    SUP_WHY="nothing holds $SUP_DIR/supervisor.lock, so pid $_pid is not a running supervisor"
    return 1
  fi
  holds_fd_on "$_pid" "$(canonical "$SUP_DIR/supervisor.lock")"
  case $? in
    0) ;;
    1) SUP_WHY="pid $_pid does not hold supervisor.lock (another process does)"; return 1 ;;
    *) SUP_WHY="cannot read /proc/$_pid/fd to confirm pid $_pid holds supervisor.lock"; return 2 ;;
  esac
  SUP_PID="$_pid"
  if [ -f "$SUP_DIR/hold" ]; then
    SUP_WHY="held: $(head -n 1 "$SUP_DIR/hold" 2>/dev/null); it starts no Aadi until the hold is released"
  fi
  return 0
}

start_supervisor() {
  if [ ! -f "$SUPERVISOR" ] || [ ! -f "$CURRENT/dist/index.js" ]; then
    log "supervisor: ERROR: no complete current release ($SUPERVISOR or $CURRENT/dist/index.js is missing); Aadi was NOT started. Repair with: npm run deploy -- <sha>"
    return 1
  fi
  if ! command -v tmux >/dev/null 2>&1; then
    log "supervisor: ERROR: tmux is not installed; Aadi was NOT started"
    return 1
  fi
  if tmux has-session -t aadi </dev/null >/dev/null 2>&1 3>&-; then
    log "supervisor: tmux session aadi already exists; not starting another"
  elif tmux new-session -d -s aadi "(termux-wake-lock || true); sh '$SUPERVISOR'" </dev/null >/dev/null 2>&1 3>&-; then
    log "supervisor: created tmux session aadi for $(cd "$CURRENT" 2>/dev/null && pwd -P)"
  else
    log "supervisor: ERROR: could not create tmux session aadi (exit $?); Aadi was NOT started"
    return 1
  fi
  # A stopped file or supervisor.pid from before this boot stays until the new
  # supervisor takes its lock, so only the state after the wait counts.
  _i=0
  while :; do
    supervisor_state
    _state=$?
    [ "$_state" = 0 ] && break
    if [ "$_i" -ge 20 ]; then
      if [ "$_state" = 2 ]; then
        log "supervisor: ERROR: could not verify it 20 s after starting it: $SUP_WHY"
      else
        log "supervisor: ERROR: not running 20 s after starting it: $SUP_WHY; see ~/aadi/shared/logs/supervisor.log"
      fi
      return 1
    fi
    sleep 1
    _i=$((_i + 1))
  done
  log "supervisor: running (pid $SUP_PID is supervise.sh and holds supervisor.lock); it starts Aadi itself, see ~/aadi/shared/logs/supervisor.log"
  if [ -n "$SUP_WHY" ]; then log "supervisor: WARNING: $SUP_WHY"; fi
  return 0
}

main() {
  MAIN_RAN=1
  log "started ($MODE; logging to $LOG_KIND)"
  if [ "$MODE" = --reconnect-loop ]; then
    start_reconnect_loop
    return $?
  fi

  _status=0
  if _out="$(termux-wake-lock 2>&1 </dev/null 3>&-)"; then
    log "wake lock: requested"
  else
    log "wake lock: FAILED (exit $?): $(first_line "$_out")"
    _status=1
  fi

  process_named sshd
  case $? in
    0) log "sshd: already running" ;;
    *)
      sshd </dev/null >/dev/null 2>&1 3>&-
      _rc=$?
      sleep 1
      process_named sshd
      case $? in
        0) log "sshd: running (exit $_rc)" ;;
        1) log "sshd: FAILED: no sshd process after starting it (exit $_rc)"; _status=1 ;;
        *) log "sshd: NOT VERIFIED: exit $_rc, but its process could not be confirmed from /proc"; _status=1 ;;
      esac
      ;;
  esac

  # Wait for Wi-Fi / Tailscale to be ready after boot, then connect the VPN. The exit
  # status says whether Android accepted the intent, not whether the VPN connected.
  sleep 20
  if _out="$("$AM" broadcast --user 0 -n com.tailscale.ipn/.IPNReceiver -a com.tailscale.ipn.CONNECT_VPN 2>&1 </dev/null 3>&-)"; then
    log "Tailscale CONNECT_VPN: broadcast sent"
  else
    log "Tailscale CONNECT_VPN: FAILED (exit $?): $(first_line "$_out")"
    _status=1
  fi
  if _out="$("$AM" start --user 0 -n com.tailscale.ipn/.MainActivity 2>&1 </dev/null 3>&-)"; then
    log "Tailscale MainActivity: started"
  else
    log "Tailscale MainActivity: FAILED (exit $?): $(first_line "$_out")"
    _status=1
  fi
  start_reconnect_loop || _status=1

  start_supervisor || _status=1
  log "finished: $(if [ "$_status" = 0 ]; then echo "every service started and was verified"; else echo "at least one service did NOT start or could not be verified (see above)"; fi)"
  return "$_status"
}

if log_file_usable; then
  LOG_KIND=file
  main 3>>"$LOG"
  STATUS=$?
fi
# If the log file could not be used, or the redirection failed anyway (main never ran),
# fall back to stderr, then /dev/null. A failed redirection skips main; it never exits.
if [ "$MAIN_RAN" = 0 ]; then
  LOG_KIND=stderr
  main 3>&2
  STATUS=$?
fi
if [ "$MAIN_RAN" = 0 ]; then
  LOG_KIND=/dev/null
  main 3>/dev/null
  STATUS=$?
fi
exit "$STATUS"
