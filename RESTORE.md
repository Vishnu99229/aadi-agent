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

1. From the Mac repo: `npm run phone:pause`
2. Copy the restored `aadi.db` into place (this replaces the live database):

```sh
. scripts/phone-host.sh
scp -P "$PHONE_PORT" aadi.db "$PHONE:~/aadi-agent/aadi.db"
```

3. `npm run phone:resume`
4. Confirm Aadi is up, then in Telegram send `/accounts`.

## Wireless screen mirroring

From the Mac, Tailscale on the personal account (`vishnu.rajan294@gmail.com`):

```sh
npm run phone:wifi     # USB cable once — turns on network ADB
npm run phone:screen   # unplug; mirrors over Tailscale
```

After a reboot, network ADB is off: plug in USB and run `phone:wifi` again. If the phone is unreachable, the Mac is probably on Epicode's tailnet — switch Tailscale to personal.

## Phone boot script

`scripts/phone-boot.sh` is the source of truth for `~/.termux/boot/start-aadi.sh`. Termux:Boot runs it on power-up: wake lock, wait ~20s, broadcast Tailscale `CONNECT_VPN` to `com.tailscale.ipn/.IPNReceiver` with a `MainActivity` fallback, a 10-minute reconnect loop, `sshd`, then Aadi in tmux: the supervisor (`~/aadi/current/scripts/phone/supervise.sh`) once the release layout exists, otherwise the old loop (`cd ~/aadi-agent && npm start`). Deploys and `/build` never install or overwrite this file.

On a fresh phone, after Termux SSH works:

```sh
npm run phone:install-boot
```

That shows a diff, backs up the phone copy, then installs the repo script. It only runs when you invoke it.

Phone settings it relies on:

- Termux, Termux:Boot, and Tailscale from the same sources as now
- Tailscale Always-on VPN **ON**, “Block connections without VPN” **OFF**
- Battery Unrestricted + Autostart for Termux, Termux:Boot, and Tailscale
- Wall charger
- No screen lock
