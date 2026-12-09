#!/bin/sh
# Starts the current release's supervisor in tmux session aadi (docs/DEPLOY.md,
# "Supervisor"). There is no fallback to the old ~/aadi-agent folder: without a complete
# ~/aadi/current it starts nothing, says why and exits non-zero.
. "$(CDPATH= cd -- "$(dirname "$0")" && pwd)/phone-host.sh"
ssh -p "$PHONE_PORT" "$PHONE" sh -s <<'REMOTE'
CURRENT="$HOME/aadi/current"
SUPERVISOR="$CURRENT/scripts/phone/supervise.sh"
command -v tmux >/dev/null 2>&1 || { echo "REFUSED: tmux is not installed on the phone. Nothing was started."; exit 1; }
if tmux has-session -t aadi 2>/dev/null; then
  echo "tmux session aadi already running."
  exit 0
fi
if [ ! -f "$SUPERVISOR" ] || [ ! -f "$CURRENT/dist/index.js" ]; then
  echo "REFUSED: no complete current release ($SUPERVISOR or $CURRENT/dist/index.js is missing). Nothing was started. Deploy with: npm run deploy -- <sha>"
  exit 1
fi
if [ -f "$HOME/aadi/shared/supervisor/hold" ]; then
  echo "Note: the supervisor is held and will start nothing until the hold is released: $(head -n 1 "$HOME/aadi/shared/supervisor/hold")"
  echo "Release it with npm run deploy -- --resume, or roll back with npm run deploy -- --rollback --yes."
fi
if ! tmux new-session -d -s aadi "(termux-wake-lock || true); sh '$SUPERVISOR'"; then
  echo "FAILED: could not start tmux session aadi."
  exit 1
fi
echo "Started the supervisor in tmux session aadi ($(cd "$CURRENT" && pwd -P))."
REMOTE
