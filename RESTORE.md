# Restore Aadi's database

The live database is `~/aadi/shared/aadi.db` on the phone after the move to the release layout (`docs/DEPLOY.md`), and `~/aadi-agent/aadi.db` before it. Deploy never overwrites it. Two kinds of backup exist.

## Pre-deploy backups on the phone (unencrypted)

Each deploy and rollback backs up the phone database, after Aadi has stopped, to `~/aadi/shared/backups/aadi-pre-<sha7>-YYYYMMDDTHHMMSSZ.db` (SQLite backup API, integrity-checked; `deploy-state.json` records the path). These files are already SQLite — do not decrypt them. Older Mac snapshots in the repo's `backups/` came from the removed rsync deploy.

## Telegram backups (encrypted)

Sunday 21:00 and `/backup` send `aadi-YYYYMMDD-HHMM.db.enc`. Decrypt with the same `BACKUP_PASSWORD` stored in `.env` (and in your password manager):

```sh
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 \
  -in aadi-YYYYMMDD-HHMM.db.enc -out aadi.db \
  -pass env:BACKUP_PASSWORD
```

Check it:

```sh
sqlite3 aadi.db "PRAGMA integrity_check; SELECT id, name FROM accounts;"
```

## Put the file back on the phone

Only one copy of Aadi may run at a time.

1. From the Mac repo: `npm run phone:pause`. It closes tmux session `aadi`, and the supervisor stops Aadi gracefully.
2. Wait until Aadi has exited, and check there is no hot journal. Wait until this prints `stopped`, with no journal listed:

```sh
. scripts/phone-host.sh
ssh -p "$PHONE_PORT" "$PHONE" 'test -e ~/aadi/shared/supervisor/app.pid && echo "still running" || echo stopped; ls ~/aadi/shared/aadi.db-journal 2>/dev/null'
```

   If a journal is listed, Aadi did not stop cleanly: do not continue.
3. Keep the current database, then put the restored one in place with a single rename (this replaces the live database at `~/aadi/shared/aadi.db`):

```sh
scp -P "$PHONE_PORT" aadi.db "$PHONE:~/aadi/shared/aadi.db.restoring"
ssh -p "$PHONE_PORT" "$PHONE" 'cd ~/aadi/shared && cp -p aadi.db "aadi.db.before-restore-$(date -u +%Y%m%dT%H%M%SZ)" && chmod 600 aadi.db.restoring && mv aadi.db.restoring aadi.db'
```

   Never copy it to `~/aadi-agent/aadi.db`. That is the pre-release-layout folder, and nothing starts it any more.
4. `npm run phone:resume`. It starts only the current release's supervisor. If `~/aadi/current` is incomplete, it refuses and starts nothing. Aadi also refuses a database whose schema version the release does not support (`docs/DEPLOY.md`, "Schema versions"). Either way, `~/aadi/shared/logs/supervisor.log` and `aadi.log` say why.
5. Confirm Aadi is up, then in Telegram send `/accounts`.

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

There is no fallback to `~/aadi-agent`. Without a complete `~/aadi/current`, it starts no Aadi and logs an `ERROR`, while sshd and Tailscale stay up. Each step's actual result goes to `~/.termux/boot-logs/boot.log`, or to stderr or nowhere if that log cannot be written; a logging failure never stops a service. Deploys and `/build` never install or overwrite this file.

On a fresh phone, after Termux SSH works:

```sh
npm run phone:install-boot
```

It shows a diff and installs the repo script in a single rename. Before anything changes, it refuses unknown files in `~/.termux/boot/` (unless `--move-unknown`) and stops any legacy reconnect loop. It moves leftovers to `~/.termux/boot-backups/`, verifies the result, and makes sure exactly one managed reconnect loop runs. Running it again changes nothing. It only runs when you invoke it. Details: `docs/DEPLOY.md`, "Boot".

Phone settings it relies on:

- Termux, Termux:Boot, and Tailscale from the same sources as now
- Tailscale Always-on VPN **ON**, “Block connections without VPN” **OFF**
- Battery Unrestricted + Autostart for Termux, Termux:Boot, and Tailscale
- Wall charger
- No screen lock
