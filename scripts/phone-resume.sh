#!/bin/sh
# Starts the current release's supervisor in tmux session aadi (docs/DEPLOY.md,
# "Supervisor"). There is no fallback to the old ~/aadi-agent folder: without a complete
# ~/aadi/current it starts nothing, says why and exits non-zero. Success is reported only
# once the supervisor is verified as start-aadi.sh verifies it at boot: no stopped file,
# supervisor.pid names a live `sh .../scripts/phone/supervise.sh`, and that process holds
# supervisor.lock. A process whose /proc entries cannot be read is reported as unverified.
. "$(CDPATH= cd -- "$(dirname "$0")" && pwd)/phone-host.sh"
ssh -p "$PHONE_PORT" "$PHONE" sh -s <<'REMOTE'
CURRENT="$HOME/aadi/current"
SUPERVISOR="$CURRENT/scripts/phone/supervise.sh"
SUP_DIR="$HOME/aadi/shared/supervisor"
SOH="$(printf '\001')"

# 0: verified. 1: not running (WHY). 2: cannot verify (WHY).
supervisor_state() {
  WHY=""
  if [ -f "$SUP_DIR/stopped" ]; then WHY="stopped: $(head -n 1 "$SUP_DIR/stopped" 2>/dev/null)"; return 1; fi
  read -r pid 2>/dev/null < "$SUP_DIR/supervisor.pid" || { WHY="no supervisor.pid"; return 1; }
  case "$pid" in *[!0-9]*|"") WHY="supervisor.pid holds no pid"; return 1 ;; esac
  if [ ! -e "/proc/$pid" ] && ! kill -0 "$pid" 2>/dev/null; then WHY="pid $pid is not running"; return 1; fi
  argv="$(tr '\000' "$SOH" 2>/dev/null < "/proc/$pid/cmdline")" || { WHY="cannot read /proc/$pid/cmdline"; return 2; }
  case "$argv" in
    "sh$SOH"*"/scripts/phone/supervise.sh$SOH"|*"/sh$SOH"*"/scripts/phone/supervise.sh$SOH") ;;
    *) WHY="pid $pid is not supervise.sh (stale supervisor.pid)"; return 1 ;;
  esac
  case "${argv#*"$SOH"}" in *"$SOH"*"$SOH"*) WHY="pid $pid has unexpected arguments"; return 1 ;; esac
  flock -n -E 75 "$SUP_DIR/supervisor.lock" true </dev/null >/dev/null 2>&1
  [ $? = 75 ] || { WHY="nothing holds supervisor.lock"; return 1; }
  [ -r "/proc/$pid/fd" ] && [ -x "/proc/$pid/fd" ] || { WHY="cannot read /proc/$pid/fd"; return 2; }
  lock="$(cd "$SUP_DIR" && pwd -P)/supervisor.lock"
  for fd in "/proc/$pid/fd/"*; do
    [ "$(readlink "$fd" 2>/dev/null)" = "$lock" ] && return 0
  done
  WHY="pid $pid does not hold supervisor.lock"
  return 1
}

verify() {
  i=0
  while :; do
    supervisor_state
    state=$?
    if [ "$state" = 0 ]; then
      echo "Verified: the supervisor runs (pid $pid is supervise.sh and holds supervisor.lock) for $(cd "$CURRENT" && pwd -P)."
      if [ -f "$SUP_DIR/hold" ]; then
        echo "Note: it is held and starts no Aadi until the hold is released: $(head -n 1 "$SUP_DIR/hold")"
        echo "Release it with npm run deploy -- --resume, or roll back with npm run deploy -- --rollback --yes."
      fi
      exit 0
    fi
    if [ "$i" -ge 20 ]; then
      if [ "$state" = 2 ]; then
        echo "UNVERIFIED: $1, but the supervisor could not be verified after 20 s: $WHY."
      else
        echo "FAILED: $1, but the supervisor is not running after 20 s: $WHY. See ~/aadi/shared/logs/supervisor.log and tmux attach -t aadi."
      fi
      exit 1
    fi
    sleep 1
    i=$((i + 1))
  done
}

command -v tmux >/dev/null 2>&1 || { echo "REFUSED: tmux is not installed on the phone. Nothing was started."; exit 1; }
command -v flock >/dev/null 2>&1 || { echo "REFUSED: flock is not installed on the phone (pkg install util-linux). Nothing was started."; exit 1; }
if tmux has-session -t aadi 2>/dev/null; then
  verify "tmux session aadi already exists (nothing new was started)"
fi
if [ ! -f "$SUPERVISOR" ] || [ ! -f "$CURRENT/dist/index.js" ]; then
  echo "REFUSED: no complete current release ($SUPERVISOR or $CURRENT/dist/index.js is missing). Nothing was started. Deploy with: npm run deploy -- <sha>"
  exit 1
fi
if ! tmux new-session -d -s aadi "(termux-wake-lock || true); sh '$SUPERVISOR'" </dev/null >/dev/null 2>&1; then
  echo "FAILED: could not start tmux session aadi."
  exit 1
fi
verify "tmux session aadi was started"
REMOTE
