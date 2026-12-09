#!/data/data/com.termux/files/usr/bin/sh
# Termux:Boot entry point, installed as ~/.termux/boot/start-aadi.sh by
# npm run phone:install-boot (docs/DEPLOY.md, "Boot"). It must stay the only file in
# ~/.termux/boot/: Termux:Boot runs every regular file there, and sets the execute bit on
# any file that lacks it first.
#
# Order: wake lock, sshd, Tailscale (connect, then one reconnect loop), the release
# supervisor. sshd and Tailscale come first and never depend on Aadi, so the phone stays
# reachable when Aadi cannot start. There is no fallback to the old ~/aadi-agent folder:
# its database is older than ~/aadi/shared/aadi.db, so starting it would be worse than
# starting nothing.
set -u

LOG_DIR="$HOME/.termux/boot-logs"
LOG="$LOG_DIR/boot.log"
TS_LOCK="$LOG_DIR/tailscale-reconnect.lock"
AM="/data/data/com.termux/files/usr/bin/am"
CURRENT="$HOME/aadi/current"
SUPERVISOR="$CURRENT/scripts/phone/supervise.sh"

mkdir -p "$LOG_DIR"
if [ -f "$LOG" ] && [ "$(wc -c < "$LOG")" -gt 1048576 ]; then
  mv -f "$LOG" "$LOG.1"
fi

log() {
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) boot[$$]: $*" >> "$LOG"
}

log "started"
termux-wake-lock >> "$LOG" 2>&1 || log "termux-wake-lock failed"

if pgrep -x sshd >/dev/null 2>&1; then
  log "sshd already running"
else
  sshd >> "$LOG" 2>&1 || log "sshd failed to start"
fi

# Wait for Wi-Fi / Tailscale to be ready after boot, then connect the VPN.
sleep 20
log "CONNECT_VPN"
"$AM" broadcast --user 0 \
  -n com.tailscale.ipn/.IPNReceiver \
  -a com.tailscale.ipn.CONNECT_VPN >> "$LOG" 2>&1
log "start Tailscale MainActivity"
"$AM" start --user 0 -n com.tailscale.ipn/.MainActivity >> "$LOG" 2>&1

# Re-send CONNECT_VPN every 10 minutes (harmless if already connected). The loop holds
# TS_LOCK for its whole life, so a second run of this script cannot start another one.
if command -v flock >/dev/null 2>&1; then
  AM="$AM" LOG="$LOG" nohup flock -n "$TS_LOCK" sh -c '
    while true; do
      sleep 600
      echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) tailscale-loop[$$]: CONNECT_VPN" >> "$LOG"
      "$AM" broadcast --user 0 \
        -n com.tailscale.ipn/.IPNReceiver \
        -a com.tailscale.ipn.CONNECT_VPN >> "$LOG" 2>&1
    done
  ' >/dev/null 2>&1 &
  log "Tailscale reconnect loop requested (exits at once if one already holds $TS_LOCK)"
else
  log "flock is not installed (pkg install util-linux); no Tailscale reconnect loop started"
fi

# Aadi: only the supervisor of the current release (docs/DEPLOY.md, "Supervisor").
if [ ! -f "$SUPERVISOR" ] || [ ! -f "$CURRENT/dist/index.js" ]; then
  log "ERROR: no complete current release ($SUPERVISOR or $CURRENT/dist/index.js is missing); Aadi was NOT started. sshd and Tailscale are up. Repair with: npm run deploy -- <sha>"
  exit 1
fi
if ! command -v tmux >/dev/null 2>&1; then
  log "ERROR: tmux is not installed; Aadi was NOT started"
  exit 1
fi
if tmux has-session -t aadi 2>/dev/null; then
  log "tmux session aadi already exists; not starting another supervisor"
  exit 0
fi
if tmux new-session -d -s aadi "(termux-wake-lock || true); sh '$SUPERVISOR'" >> "$LOG" 2>&1; then
  log "started the supervisor in tmux session aadi ($SUPERVISOR -> $(cd "$CURRENT" && pwd -P))"
else
  log "ERROR: could not start tmux session aadi; Aadi was NOT started"
  exit 1
fi
