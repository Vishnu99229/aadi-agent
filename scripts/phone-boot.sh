#!/data/data/com.termux/files/usr/bin/sh
# Termux:Boot entry point, installed as ~/.termux/boot/start-aadi.sh by
# npm run phone:install-boot (docs/DEPLOY.md, "Boot"). It must stay the only file in
# ~/.termux/boot/: Termux:Boot runs every regular file there, and sets the execute bit on
# any file that lacks it first.
#
#   start-aadi.sh                   boot: wake lock, sshd, Tailscale, reconnect loop, supervisor
#   start-aadi.sh --reconnect-loop  only make sure the one managed reconnect loop runs
#                                   (the installer runs this after stopping legacy loops)
#
# Logging is best effort: ~/.termux/boot-logs/boot.log, else stderr, else /dev/null. Every
# command writes through fd 3, which is always open, so no logging failure can keep a
# service from starting. Each result is checked and logged as it is, never assumed; the
# exit status is non-zero when any service did not start.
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
SUP_PID_FILE="$HOME/aadi/shared/supervisor/supervisor.pid"
MAIN_RAN=0
STATUS=0

log() {
  _line="$(date -u +%Y-%m-%dT%H:%M:%SZ) boot[$$]: $*"
  echo "$_line" 2>/dev/null >&3
  if [ "$MODE" != boot ]; then echo "$_line" 2>/dev/null; fi
  return 0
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

# 0: a process named $1 runs. 1: none. 2: cannot tell (no readable /proc).
process_named() {
  [ -r /proc/self/comm ] || return 2
  for _comm in /proc/[0-9]*/comm; do
    _name=""
    read -r _name 2>/dev/null < "$_comm" || continue
    [ "$_name" = "$1" ] && return 0
  done
  return 1
}

# 0 while some process holds TS_LOCK, the managed loop's lock for its whole life.
reconnect_loop_running() {
  flock -n -E 75 "$TS_LOCK" true 2>/dev/null
  [ $? = 75 ]
}

LOOP_SCRIPT='
while true; do
  sleep 600
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) tailscale-loop[$$]: CONNECT_VPN" 2>/dev/null >&3
  "$AM" broadcast --user 0 \
    -n com.tailscale.ipn/.IPNReceiver \
    -a com.tailscale.ipn.CONNECT_VPN >&3 2>&3
  rc=$?
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) tailscale-loop[$$]: CONNECT_VPN exit $rc" 2>/dev/null >&3
done'

# Exactly one managed loop re-sends CONNECT_VPN every 10 minutes: it holds TS_LOCK (outside
# the log folder, so a logging failure cannot stop it) for its whole life, and a second
# start waits 5 s for the lock and exits. It never inherits a caller's lock (fds 4-9) or,
# when logging is not to the file, the caller's stderr.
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
  if [ "$LOG_KIND" = file ]; then
    AM="$AM" nohup flock -w 5 "$TS_LOCK" sh -c "$LOOP_SCRIPT" </dev/null >/dev/null 2>&3 4>&- 5>&- 6>&- 7>&- 8>&- 9>&- &
  else
    AM="$AM" nohup flock -w 5 "$TS_LOCK" sh -c "$LOOP_SCRIPT" </dev/null >/dev/null 2>/dev/null 3>/dev/null 4>&- 5>&- 6>&- 7>&- 8>&- 9>&- &
  fi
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

# The supervisor recorded in supervisor.pid is alive and is supervise.sh. Sets SUP_PID.
supervisor_alive() {
  SUP_PID=""
  read -r _pid 2>/dev/null < "$SUP_PID_FILE" || return 1
  case "$_pid" in *[!0-9]*|"") return 1 ;; esac
  kill -0 "$_pid" 2>/dev/null || return 1
  if [ -r "/proc/$_pid/cmdline" ]; then
    tr '\000' ' ' 2>/dev/null < "/proc/$_pid/cmdline" | grep -q "supervise.sh" || return 1
  fi
  SUP_PID="$_pid"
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
  if tmux has-session -t aadi 2>/dev/null; then
    log "supervisor: tmux session aadi already exists; not starting another"
  elif tmux new-session -d -s aadi "(termux-wake-lock || true); sh '$SUPERVISOR'" >&3 2>&3; then
    log "supervisor: created tmux session aadi for $(cd "$CURRENT" 2>/dev/null && pwd -P)"
  else
    log "supervisor: ERROR: could not create tmux session aadi (exit $?); Aadi was NOT started"
    return 1
  fi
  _i=0
  while [ "$_i" -lt 20 ]; do
    if supervisor_alive; then
      log "supervisor: running (pid $SUP_PID); it starts Aadi itself, see ~/aadi/shared/logs/supervisor.log"
      return 0
    fi
    sleep 1
    _i=$((_i + 1))
  done
  log "supervisor: ERROR: no live supervisor in $SUP_PID_FILE 20 s after starting it; see ~/aadi/shared/logs/supervisor.log"
  return 1
}

main() {
  MAIN_RAN=1
  log "started ($MODE; logging to $LOG_KIND)"
  if [ "$MODE" = --reconnect-loop ]; then
    start_reconnect_loop
    return $?
  fi

  _status=0
  if termux-wake-lock >&3 2>&3; then
    log "wake lock: requested"
  else
    log "wake lock: FAILED (exit $?)"
    _status=1
  fi

  process_named sshd
  case $? in
    0) log "sshd: already running" ;;
    *)
      sshd >&3 2>&3
      _rc=$?
      sleep 1
      process_named sshd
      case $? in
        0) log "sshd: running (exit $_rc)" ;;
        1) log "sshd: FAILED: no sshd process after starting it (exit $_rc)"; _status=1 ;;
        *) if [ "$_rc" = 0 ]; then log "sshd: started (exit 0; /proc unreadable, process not verified)"; else log "sshd: FAILED (exit $_rc)"; _status=1; fi ;;
      esac
      ;;
  esac

  # Wait for Wi-Fi / Tailscale to be ready after boot, then connect the VPN. The exit
  # status says whether Android accepted the intent, not whether the VPN connected.
  sleep 20
  if "$AM" broadcast --user 0 \
    -n com.tailscale.ipn/.IPNReceiver \
    -a com.tailscale.ipn.CONNECT_VPN >&3 2>&3; then
    log "Tailscale CONNECT_VPN: broadcast sent"
  else
    log "Tailscale CONNECT_VPN: FAILED (exit $?)"
    _status=1
  fi
  if "$AM" start --user 0 -n com.tailscale.ipn/.MainActivity >&3 2>&3; then
    log "Tailscale MainActivity: started"
  else
    log "Tailscale MainActivity: FAILED (exit $?)"
    _status=1
  fi
  start_reconnect_loop || _status=1

  start_supervisor || _status=1
  log "finished: $(if [ "$_status" = 0 ]; then echo "every service started"; else echo "at least one service did NOT start (see above)"; fi)"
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
