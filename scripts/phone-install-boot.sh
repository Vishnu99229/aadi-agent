#!/bin/sh
# Installs scripts/phone-boot.sh as the phone's only boot file, ~/.termux/boot/start-aadi.sh
# (docs/DEPLOY.md, "Boot"). Safe to run again: with the same script installed and nothing
# else in ~/.termux/boot/ it changes nothing.
#
# The phone side is scripts/phone/install-boot.sh, the same script the migration uses. Both
# files go to a fresh mktemp folder under ~/.termux/boot-staging/ (never into the boot
# folder), which is removed afterwards whatever the outcome.
#   npm run phone:install-boot                    # refuses if boot/ holds unknown entries
#   npm run phone:install-boot -- --move-unknown  # moves them to ~/.termux/boot-backups/
set -e
. "$(CDPATH= cd -- "$(dirname "$0")" && pwd)/phone-host.sh"

FLAG=""
case "${1:-}" in
  "") ;;
  --move-unknown) FLAG="--move-unknown" ;;
  *) echo "usage: $0 [--move-unknown]" >&2; exit 2 ;;
esac

ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/scripts/phone-boot.sh"
INSTALLER="$ROOT/scripts/phone/install-boot.sh"
REMOTE_REL=".termux/boot/start-aadi.sh"

for file in "$SRC" "$INSTALLER"; do
  if [ ! -f "$file" ]; then
    echo "Missing $file"
    exit 1
  fi
  sh -n "$file"
done
if grep -Eq 'cd[[:space:]]+(~|\$HOME)/aadi-agent|npm start' "$SRC"; then
  echo "Refusing: $SRC still starts the old ~/aadi-agent folder."
  exit 1
fi
SUM="$(shasum -a 256 "$SRC" | cut -d' ' -f1)"

CURRENT="$(mktemp)"
REMOTE_DIR=""
cleanup() {
  rm -f "$CURRENT"
  if [ -n "$REMOTE_DIR" ]; then
    ssh -p "$PHONE_PORT" "$PHONE" "rm -rf '$REMOTE_DIR'" || echo "Could not remove $REMOTE_DIR on the phone (outside the boot folder, harmless)."
  fi
}
trap cleanup EXIT

if scp -q -P "$PHONE_PORT" "$PHONE:$REMOTE_REL" "$CURRENT" 2>/dev/null; then
  echo "Diff (phone ~/.termux/boot/start-aadi.sh vs repo scripts/phone-boot.sh):"
  if diff -u "$CURRENT" "$SRC"; then
    echo "(no differences)"
  fi
else
  echo "No existing ~/.termux/boot/start-aadi.sh on the phone."
  echo "Diff (empty vs repo scripts/phone-boot.sh):"
  diff -u /dev/null "$SRC" || true
fi

REMOTE_DIR="$(ssh -p "$PHONE_PORT" "$PHONE" 'mkdir -p ~/.termux/boot-staging && chmod 700 ~/.termux/boot-staging && mktemp -d ~/.termux/boot-staging/upload.XXXXXX')"
case "$REMOTE_DIR" in
  /*/.termux/boot-staging/upload.*) ;;
  *) echo "Could not create an upload folder on the phone (got '$REMOTE_DIR')."; REMOTE_DIR=""; exit 1 ;;
esac
scp -q -P "$PHONE_PORT" "$SRC" "$PHONE:$REMOTE_DIR/phone-boot.sh"
scp -q -P "$PHONE_PORT" "$INSTALLER" "$PHONE:$REMOTE_DIR/install-boot.sh"
ssh -p "$PHONE_PORT" "$PHONE" "sh '$REMOTE_DIR/install-boot.sh' '$REMOTE_DIR/phone-boot.sh' '$SUM' $FLAG"
echo "Boot logs on the phone: ~/.termux/boot-logs/boot.log"
