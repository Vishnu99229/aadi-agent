#!/bin/sh
# Installs scripts/phone-boot.sh as the phone's only boot file, ~/.termux/boot/start-aadi.sh
# (docs/DEPLOY.md, "Boot"). Safe to run again: with the same script installed and nothing
# else in ~/.termux/boot/ it changes nothing.
#
# - Termux:Boot runs every regular file in ~/.termux/boot/, and sets the execute bit on
#   any file without it, so no backup, temp file or log may ever live there. Backups go to
#   ~/.termux/boot-backups/<time>/, the upload is staged in ~/.termux/boot-staging/.
# - Known leftovers of earlier installs (start-aadi.sh.*, tailscale-am.log) are moved
#   into the backup folder. Any other entry stops the install before anything changes,
#   unless --move-unknown is given, which moves those too.
# - The new script is checksum- and syntax-checked on the phone, then put in place with
#   one rename on the same filesystem, so a reboot sees either the old file or the new one.
set -e
. "$(CDPATH= cd -- "$(dirname "$0")" && pwd)/phone-host.sh"

MOVE_UNKNOWN=0
case "${1:-}" in
  "") ;;
  --move-unknown) MOVE_UNKNOWN=1 ;;
  *) echo "usage: $0 [--move-unknown]" >&2; exit 2 ;;
esac

ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/scripts/phone-boot.sh"
REMOTE_REL=".termux/boot/start-aadi.sh"
STAGE_REL=".termux/boot-staging/start-aadi.sh.incoming"

if [ ! -f "$SRC" ]; then
  echo "Missing $SRC"
  exit 1
fi
sh -n "$SRC"
if grep -Eq 'cd[[:space:]]+(~|\$HOME)/aadi-agent|npm start' "$SRC"; then
  echo "Refusing: $SRC still starts the old ~/aadi-agent folder."
  exit 1
fi
SUM="$(shasum -a 256 "$SRC" | cut -d' ' -f1)"

CURRENT="$(mktemp)"
trap 'rm -f "$CURRENT"' EXIT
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

ssh -p "$PHONE_PORT" "$PHONE" 'mkdir -p ~/.termux/boot ~/.termux/boot-staging && chmod 700 ~/.termux/boot-staging'
scp -q -P "$PHONE_PORT" "$SRC" "$PHONE:$STAGE_REL"

stamp="$(TZ=Asia/Kolkata date +%Y%m%d-%H%M%S)"
ssh -p "$PHONE_PORT" "$PHONE" "sh -s '$SUM' '$stamp' '$MOVE_UNKNOWN'" <<'REMOTE'
set -u
SUM="$1"
STAMP="$2"
MOVE_UNKNOWN="$3"
BOOT="$HOME/.termux/boot"
TARGET="$BOOT/start-aadi.sh"
STAGED="$HOME/.termux/boot-staging/start-aadi.sh.incoming"
BACKUPS="$HOME/.termux/boot-backups"
BACKUP="$BACKUPS/$STAMP-$$"

refuse() {
  rm -f "$STAGED"
  echo "REFUSED: $*. Nothing in $BOOT was changed."
  exit 1
}

[ "$(sha256sum "$STAGED" | cut -d' ' -f1)" = "$SUM" ] || refuse "the uploaded script does not match the repo (sha256)"
sh -n "$STAGED" || refuse "the uploaded script has a shell syntax error"

# Every entry Termux:Boot could run, dotfiles included, other than the target itself.
obsolete=""
unknown=""
for path in "$BOOT"/* "$BOOT"/.[!.]* "$BOOT"/..?*; do
  [ -e "$path" ] || [ -L "$path" ] || continue
  name="$(basename "$path")"
  case "$name" in
    start-aadi.sh) ;;
    start-aadi.sh.*|tailscale-am.log) obsolete="$obsolete$name
" ;;
    *) unknown="$unknown$name
" ;;
  esac
done
if [ -n "$unknown" ] && [ "$MOVE_UNKNOWN" != 1 ]; then
  refuse "$BOOT holds entries this installer does not know ($(printf '%s' "$unknown" | tr '\n' ' ' | sed 's/ $//')), and Termux:Boot would run every one at boot. Move them out yourself, or run npm run phone:install-boot -- --move-unknown to move them into $BACKUPS"
fi

fail() {
  rm -f "$STAGED"
  echo "FAILED: $*. Check $BOOT and $BACKUP, then run npm run phone:install-boot again."
  exit 1
}

backup() {
  mkdir -p "$BACKUP" && chmod 700 "$BACKUPS" "$BACKUP" || fail "could not create $BACKUP"
}

changed=0
leftovers="$obsolete"
if [ "$MOVE_UNKNOWN" = 1 ]; then
  leftovers="$leftovers$unknown"
fi
if [ -n "$leftovers" ]; then
  backup
  set -f
  old_ifs="$IFS"
  IFS='
'
  for name in $leftovers; do
    mv "$BOOT/$name" "$BACKUP/$name" || fail "could not move $BOOT/$name out of the boot folder"
    echo "Moved $BOOT/$name -> $BACKUP/$name"
  done
  IFS="$old_ifs"
  set +f
  changed=1
fi

if [ -f "$TARGET" ] && [ ! -L "$TARGET" ] && [ "$(sha256sum "$TARGET" | cut -d' ' -f1)" = "$SUM" ]; then
  rm -f "$STAGED"
  chmod 700 "$TARGET"
  echo "start-aadi.sh is already this version; not replaced."
else
  if [ -e "$TARGET" ] || [ -L "$TARGET" ]; then
    backup
    cp -P -p "$TARGET" "$BACKUP/start-aadi.sh" || fail "could not back up $TARGET; it was not replaced"
    echo "Backed up $TARGET -> $BACKUP/start-aadi.sh"
  fi
  chmod 700 "$STAGED"
  mv -f "$STAGED" "$TARGET" || fail "could not move the new script into place; the old one is unchanged"
  changed=1
  echo "Installed scripts/phone-boot.sh -> $TARGET (sha256 $SUM)"
fi

entries="$(ls -A "$BOOT")"
if [ "$entries" != "start-aadi.sh" ]; then
  echo "ERROR: $BOOT should hold only start-aadi.sh but holds: $(printf '%s' "$entries" | tr '\n' ' ')"
  exit 1
fi
[ "$changed" = 1 ] || echo "Nothing changed."
echo "$BOOT holds only start-aadi.sh. Boot logs: ~/.termux/boot-logs/boot.log"
REMOTE
