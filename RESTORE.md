# Restore Aadi's database

The live database is `~/aadi/shared/aadi.db` on the phone after the move to the release layout (`docs/DEPLOY.md`), and `~/aadi-agent/aadi.db` before it. Deploy never overwrites it. Two kinds of backup exist.

## Pre-deploy backups on the phone (unencrypted)

Each deploy and rollback backs up the phone database, after Aadi has stopped, to `~/aadi/shared/backups/aadi-pre-<sha7>-YYYYMMDDTHHMMSSZ.db` (SQLite backup API, integrity-checked; `deploy-state.json` records the path). These files are already SQLite — do not decrypt them. Older Mac snapshots in the repo's `backups/` came from the removed rsync deploy.

## Telegram backups (encrypted)

Aadi sends `aadi-YYYYMMDD-HHMM.db.enc` to the Telegram chat every Sunday at 21:00 (Asia/Kolkata), and whenever you ask it in your own words to send a backup. Decrypt with the same `BACKUP_PASSWORD` stored in `.env` (and in your password manager):

```sh
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 \
  -in aadi-YYYYMMDD-HHMM.db.enc -out aadi.db \
  -pass env:BACKUP_PASSWORD
```

To restore a pre-deploy backup instead, copy it from the phone to the Mac first (`scp -P "$PHONE_PORT" "$PHONE:~/aadi/shared/backups/<file>.db" aadi.db`) and follow the same steps.

## Restore it

Replacing the live database is safe only while nothing has it open, nothing can start
Aadi or a deploy, and no SQLite side file (`-journal`, `-wal`, `-shm`) is left next to
either file. A side file belongs to its own database. A hot journal next to the live
database, left beside a different file, would be applied to that file and corrupt it, so
side files are never deleted or moved by this procedure. Aadi uses SQLite's default
rollback journal, so normally there is no side file at all. The live database is
`~/aadi/shared/aadi.db`. Never copy anything to `~/aadi-agent/aadi.db`: that folder is
from before the release layout, and nothing starts it.

Run everything from the Mac repo, with `. scripts/phone-host.sh` done once in the shell.

### 1. Check the file on the Mac

```sh
sqlite3 aadi.db "PRAGMA integrity_check;"   # must print: ok
sqlite3 aadi.db "PRAGMA journal_mode;"      # must print: delete
sqlite3 aadi.db "PRAGMA user_version;"      # the file's schema version
ls aadi.db-journal aadi.db-wal aadi.db-shm 2>/dev/null   # must print nothing
```

Then check what the older file would do again. Anything that was still scheduled when
the backup was taken but has been sent since then would be sent a second time:

```sh
sqlite3 aadi.db "SELECT 'scheduled_send', id, status, send_at FROM scheduled_sends WHERE status IN ('scheduled','held','sending');
SELECT 'sequence_step', sequence_id, step_no, status, scheduled_at FROM sales_sequence_steps WHERE status IN ('planned','sending');"
```

Compare each row with Gmail's Sent folder. Mark the ones already sent in this file before
uploading it: set `scheduled_sends.status = 'cancelled'`, or
`sales_sequence_steps.status = 'skipped'` for that `sequence_id` and `step_no`. Then
repeat the integrity check.

### 2. Get exclusive access

```sh
npm run deploy -- --status        # must show: Deploy lock: free
ssh -p "$PHONE_PORT" "$PHONE" 'echo "restore in progress since $(date -u +%Y-%m-%dT%H:%M:%SZ)" > ~/aadi/shared/supervisor/hold'
npm run phone:pause
npm run deploy -- --status        # repeat until: Supervisor: not running, and Aadi: not running
```

The hold keeps any supervisor that starts (a reboot, `phone:resume`) from starting
Aadi. `phone:pause` stops the running one, and the supervisor stops Aadi gracefully. Do
not deploy or roll back until step 5: a deploy releases the hold.

### 3. Upload the file

```sh
scp -P "$PHONE_PORT" aadi.db "$PHONE:~/aadi/shared/aadi.db.restoring"
```

### 4. Check and replace on the phone

This holds `~/aadi/deploy.lock` for the whole check and replacement, so no deploy can
start meanwhile. It re-checks exclusive access and side files, compares the upload's
sha256 with the Mac's file, and uses the current release to check the file:
- SQLite's backup and `integrity_check` on a throwaway copy;
- schema compatibility against the release's `aadiRelease.supportsSchemaVersions`;
- the release check a deploy runs (`docs/DEPLOY.md`, "Unresolved external writes"), on that throwaway copy.

Only then does it back up the live database with SQLite's backup API (integrity-checked)
and replace it with one rename. Any failure refuses, and the live database is unchanged.

```sh
SUM="$(shasum -a 256 aadi.db | cut -d' ' -f1)"
ssh -p "$PHONE_PORT" "$PHONE" sh -s "$SUM" <<'REMOTE'
set -u
SUM="$1"
S="$HOME/aadi/shared"
C="$HOME/aadi/current"
NEW="$S/aadi.db.restoring"
TOOL="$C/scripts/phone/deploy-tool.cjs"
T="$(date -u +%Y%m%dT%H%M%SZ)"
CHECK="$S/backups/.restore-check-$T.db"
refuse() { rm -f "$CHECK" "$CHECK-journal"; echo "REFUSED: $*. The live database was not changed."; exit 1; }

exec 8>>"$HOME/aadi/deploy.lock"
flock -n 8 || refuse "a deploy holds ~/aadi/deploy.lock"
[ -f "$S/supervisor/hold" ] || refuse "no supervisor hold is set (step 2)"
flock -n -E 75 "$S/supervisor/supervisor.lock" true 8>&-
[ $? != 75 ] || refuse "a supervisor, or an Aadi it started, still holds supervisor.lock"
pid="$(sed -n 's/^pid=//p' "$S/supervisor/app.pid" 2>/dev/null | head -n 1)"
if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then refuse "Aadi pid $pid (app.pid) is still running"; fi
live="$(cd "$S" && pwd -P)/aadi.db"
for fd in /proc/[0-9]*/fd/*; do
  case "$(readlink "$fd" 2>/dev/null)" in
    "$live"|"$live"-*) refuse "process $(echo "$fd" | cut -d/ -f3) has the live database open" ;;
  esac
done
for f in "$S/aadi.db-journal" "$S/aadi.db-wal" "$S/aadi.db-shm" "$NEW-journal" "$NEW-wal" "$NEW-shm"; do
  [ ! -e "$f" ] || refuse "$f exists. It belongs to its database; do not delete it (see RESTORE.md)"
done
[ -f "$NEW" ] || refuse "there is no $NEW (step 3)"
[ "$(sha256sum "$NEW" | cut -d' ' -f1)" = "$SUM" ] || refuse "$NEW does not have the sha256 of the Mac's file"

node "$TOOL" backup "$C" "$NEW" "$CHECK" >/dev/null || refuse "the file failed SQLite's backup or integrity_check (above)"
schema="$(node "$TOOL" release-schema "$C")" || refuse "the current release declares no schema versions"
version="$(node "$TOOL" db-version "$C" "$NEW")" || refuse "could not read the file's schema version"
case ",${schema#* }," in
  *",$version,"*) ;;
  *) refuse "the file is schema version $version; the current release supports ${schema#* }" ;;
esac
out="$(env -i HOME="$HOME" PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" LANG="${LANG:-C.UTF-8}" \
  ${PREFIX:+PREFIX="$PREFIX"} ${LD_PRELOAD:+LD_PRELOAD="$LD_PRELOAD"} \
  ${ANDROID_ROOT:+ANDROID_ROOT="$ANDROID_ROOT"} ${ANDROID_DATA:+ANDROID_DATA="$ANDROID_DATA"} \
  AADI_DB_PATH="$CHECK" node "$C/dist/release_check.js" 2>&1)"
rc=$?
rm -f "$CHECK" "$CHECK-journal"
echo "Release check (exit $rc): $out"
[ "$rc" = 0 ] || refuse "the current release's check refused this file (3: it would repeat an unresolved write)"

if [ -f "$S/aadi.db" ]; then
  node "$TOOL" backup "$C" "$S/aadi.db" "$S/backups/aadi-before-restore-$T.db" ||
    refuse "could not back up the live database"
fi
chmod 600 "$NEW" || refuse "could not set the mode of $NEW"
mv -f "$NEW" "$S/aadi.db" || refuse "could not rename $NEW over the live database"
[ "$(sha256sum "$S/aadi.db" | cut -d' ' -f1)" = "$SUM" ] || { echo "FAILED: ~/aadi/shared/aadi.db is not the uploaded file after the rename; the previous one is $S/backups/aadi-before-restore-$T.db"; exit 1; }
echo "Restored (sha256 $SUM). The previous database is $S/backups/aadi-before-restore-$T.db."
REMOTE
```

A refusal about a side file next to the live database means Aadi did not stop cleanly.
Release the hold with `npm run deploy -- --resume` so the current release opens the
database and SQLite recovers the journal, then start again from step 2.

### 5. Start Aadi again

```sh
npm run deploy -- --resume        # releases the hold and starts the current release's supervisor
npm run deploy -- --status        # Supervisor: running, not held; Aadi: running
```

Then ask Aadi in Telegram, in your own words, to show your accounts. The panel should
list what the restored file holds. If Aadi does not come up,
`~/aadi/shared/logs/supervisor.log` and `aadi.log` say why.

## Wireless screen mirroring

From the Mac, Tailscale on the personal account (`vishnu.rajan294@gmail.com`):

```sh
npm run phone:wifi     # USB cable once — turns on network ADB
npm run phone:screen   # unplug; mirrors over Tailscale
```

After a reboot, network ADB is off: plug in USB and run `phone:wifi` again. If the phone is unreachable, the Mac is probably on Epicode's tailnet — switch Tailscale to personal.

## Phone boot script

`scripts/phone-boot.sh` is the source of truth for `~/.termux/boot/start-aadi.sh`, which must be the only file in `~/.termux/boot/`. Termux:Boot runs it on power-up, in this order:

1. Wake lock, then `sshd`.
2. Wait about 20 s, broadcast Tailscale `CONNECT_VPN` to `com.tailscale.ipn/.IPNReceiver`, and open `MainActivity`.
3. Make sure exactly one 10-minute reconnect loop runs (it holds `~/.termux/tailscale-reconnect.lock`).
4. Start the supervisor of the current release (`~/aadi/current/scripts/phone/supervise.sh`) in tmux session `aadi`.

There is no fallback to `~/aadi-agent`. Without a complete `~/aadi/current`, it starts no Aadi and logs an `ERROR`, while sshd and Tailscale stay up. Each step's actual result goes to `~/.termux/boot-logs/boot.log`, or to stderr or nowhere if that log cannot be written; a logging failure never stops a service. Deploys and builds from Telegram never install or overwrite this file.

On a fresh phone, after Termux SSH works:

```sh
npm run phone:install-boot
```

It shows a diff and installs the repo script in a single rename. Before anything changes, it refuses unknown files in `~/.termux/boot/` (unless `--move-unknown`) and stops any obsolete reconnect loop (a legacy one, or a managed one without the lock). It moves leftovers to `~/.termux/boot-backups/`, verifies the result, and makes sure exactly one managed reconnect loop runs. Running it again changes nothing. It only runs when you invoke it. Details: `docs/DEPLOY.md`, "Boot".

Phone settings it relies on:

- Termux, Termux:Boot, and Tailscale from the same sources as now
- Tailscale Always-on VPN **ON**, “Block connections without VPN” **OFF**
- Battery Unrestricted + Autostart for Termux, Termux:Boot, and Tailscale
- Wall charger
- No screen lock
