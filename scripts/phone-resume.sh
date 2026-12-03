#!/bin/sh
. "$(CDPATH= cd -- "$(dirname "$0")" && pwd)/phone-host.sh"
if ssh -p "$PHONE_PORT" "$PHONE" 'tmux has-session -t aadi 2>/dev/null'; then
  echo "tmux session aadi already running."
  exit 0
fi
# Release layout: the supervisor; before the migration, the old loop.
ssh -p "$PHONE_PORT" "$PHONE" 'if [ -f "$HOME/aadi/current/scripts/phone/supervise.sh" ]; then tmux new-session -d -s aadi "(termux-wake-lock || true); sh $HOME/aadi/current/scripts/phone/supervise.sh"; else tmux new-session -d -s aadi "cd ~/aadi-agent && (termux-wake-lock || true); while true; do npm start; sleep 5; done"; fi'
