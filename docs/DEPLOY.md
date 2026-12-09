# Deploying Aadi

Aadi runs on the Android phone (Termux). A deploy puts **one exact commit that is on
`origin/main`** on the phone:

- The Mac pushes that commit over SSH; the phone never needs GitHub credentials.
- The phone builds the commit into its own release folder while the running Aadi keeps working.
- The phone then stops Aadi gracefully, backs up the database, has the new release check a copy of it, switches a link and starts the new release.

After any failure or interruption, the same command is the retry. Nothing rolls back on
its own, and nothing ever sends `SIGKILL`.

## Layout on the phone

```
~/aadi/
  shared/                AADI_DATA_DIR: every runtime file (inventory below)
    .env, google-*.json, aadi.db, .aadi-heartbeat, shutdown-*.json
    backups/             pre-deploy database backups (SQLite backup API, integrity-checked)
                         and the shutdown report of every process a deploy stopped
    logs/                aadi.log, supervisor.log, deploy-<sha>-<time>.log
    supervisor/          supervisor.lock, supervisor.pid, app.pid, stop.lock, hold, stopped
  releases/<sha>/        one build per commit: git archive + node_modules + dist/
  current  -> releases/<sha>   what the supervisor starts
  previous -> releases/<sha>   the rollback target: the last release that reached stable before current
  repo.git/              bare repository the Mac pushes exact commits to
  deploy.lock            exclusive deploy lock (flock)
  deploy-state.json      the last deploy, stage by stage, and last_stable (below)
  settings.env           optional overrides of the settings below
  deploy-tools/<id>/     one per Mac command: that commit's scripts/phone, extracted from repo.git
```

A release holds no runtime files and no link to `shared/`. The supervisor gives Aadi the
data folder when it starts it: `AADI_DATA_DIR=~/aadi/shared`, with that folder as the
working directory. Aadi refuses to start from a release folder without `AADI_DATA_DIR`,
or with a data folder inside the release.

## Settings

Set these in `~/aadi/settings.env` (shell syntax), or in the environment:

| Setting | Default | Meaning |
|---|---|---|
| `SHUTDOWN_TIMEOUT_S` | 30 | Cap on ordinary work during a graceful stop. It never applies to a write in flight. |
| `EXIT_GRACE_S` | 90 | After the cap, how long the deploy waits for Aadi to exit when it reports no write in flight. Past this the deploy stops and reports. It never kills Aadi. |
| `READY_TIMEOUT_S` | 300 | Time the new release has to become ready. |
| `STABLE_WINDOW_S` | 120 | Time the ready process must then stay up. |
| `CRASH_LIMIT` / `CRASH_WINDOW_S` | 5 / 300 | The supervisor stops after this many crashes inside the window. |
| `KEEP_RELEASES` | 3 | Releases kept on disk. current, previous, the last stable release and a release being built are always kept. |
| `MIN_FREE_MB` | 1024 | Free space a deploy needs on `~/aadi` for a build, on top of twice the database (its backup and the release check's copy). Checked before the build and again before the stop. |

The supervisor passes these to Aadi, so Aadi's own shutdown cap is the same
`SHUTDOWN_TIMEOUT_S`.

## Deploy

On the Mac, from the repository:

```sh
npm run deploy -- <sha>
```

That is the whole procedure, also after a failure or an interruption: run the same
command again. It goes on from what is on disk (a finished build is reused, every other
step is safe to repeat), so there is no retry flag and nothing to clean up by hand.

The Mac script:

1. Reports the phone's current `deploy-state.json` first. If a deploy is already running, it follows that deploy instead of starting another.
2. Runs `git fetch origin main` and refuses anything that is not a commit on `origin/main`. Branch names, tags and unmerged commits are all refused.
3. Pushes exactly that commit to `~/aadi/repo.git` (ref `refs/deploys/<sha>`) over the SSH settings in `scripts/phone-host.sh`. It sends git objects only, never any other file.
4. Extracts that commit's own `scripts/phone/` from `repo.git` into a new `deploy-tools/<id>/` of its own, and starts `deploy.sh <sha>` from there, detached on the phone (`nohup`). No command deletes another's tools; the deploy records its folder, so a follow after a reconnect uses the same scripts.
5. Streams the phone's log. If the SSH session drops, the deploy goes on. Run the same command again: it reports the state first, then follows the running deploy.

On the phone, `scripts/phone/deploy.sh <sha>` runs these steps in order. After each stage
it writes `deploy-state.json` durably (temp file, fsync, rename) with the sha, a time per
stage, the backup path and, on failure, the reason and the recovery steps.

| Step | Stage written |
|---|---|
| a. Take `deploy.lock` (`flock -n`); refuse if another deploy holds it. If the last deploy did not finish, print its state and go on. | `started` |
| b. Refuse without enough free space (`MIN_FREE_MB`). `git archive <sha>` into `releases/.build-<sha>-<pid>/`, and write `RELEASE_SHA`. A release already built is reused unchanged. | |
| c. Dependencies: copy `node_modules` from the current release only if the `package-lock.json` hash, `node -v` and platform-arch all match. Otherwise run `npm ci` in the new folder. npm never runs in, and nothing modifies, the running release. | |
| d. `npm run build` (esbuild, `src/` → `dist/`). Steps c and d run under `env -i` with only `HOME`, `PATH`, `TMPDIR`, `LANG` and Termux's own variables: no `.env` value, no data folder, no credential path. The folder is renamed to `releases/<sha>` only after the build succeeds. | `built` |
| e. Read the database schema version (`PRAGMA user_version`). Refuse if the release's `aadiRelease.supportsSchemaVersions` does not include it. Check the free space again. | |
| f. Take `supervisor/stop.lock`, so the supervisor starts nothing. Start the supervisor if it is not running (after `npm run phone:pause`, a crash stop or a reboot). Send `SIGTERM` and wait for Aadi to exit; a write in flight is waited for, however long. Require `shutdown-report.json` for that PID with no write in flight at exit. The report is kept in `shared/backups/`. | `quiesced` |
| g. Back up `aadi.db` with SQLite's backup API to `shared/backups/aadi-pre-deploy-<sha7>-<time>.db`, then run `integrity_check` on the copy. Any failure stops the deploy. | `backed-up` |
| h. The release check: the new release opens a copy of the backup with its own migrations and shows that it keeps every unresolved external write and will run none again (below). It reports them. It refuses only if the release would repeat one, or cannot open the database. | |
| i. `previous` → `last_stable` (below), then `current` → `releases/<sha>`, each swapped atomically (`ln -sfn` + `mv -T`). With no stable release on record, `previous` is left as it is. Release `stop.lock`; the supervisor starts the new release. | `switched` |
| j. Readiness within `READY_TIMEOUT_S`: the heartbeat names exactly `<sha>` and the app PID recorded by the supervisor, shows two increasing counts of successful `getUpdates` after the inbox transaction. An empty successful poll counts. Then the same PID must stay up for `STABLE_WINDOW_S`. | `ready`, `stable` |
| k. Prune releases down to `KEEP_RELEASES`, and remove leftovers of interrupted deploys. Never deleted: current, previous, the last stable release, or a `.build-*` folder whose builder is alive. Other commands' `deploy-tools/<id>/` are removed only when over an hour old and no process runs from them or names them. | |
| l. Write `VERSION` into the release, then release the lock. | |

**The rollback target.** `deploy-state.json` keeps one record of it, `last_stable`: the
last release that passed readiness and stability (step j). Only reaching `stable` writes
it (a deploy, a rollback or the migration). Every new attempt carries it over unchanged,
so a failed, held, interrupted or unfinished attempt, a retry, a dropped SSH session or a
supervisor restart never replaces it. `--resume` does not either: a held release is
started, not proven. Step i makes `previous` point at it, and nothing is guessed from
`current`. Each record also says which release it `replaced`.

| Sequence | `previous` (the rollback target) |
|---|---|
| A stable, B fails | A |
| A stable, B fails, C fails | A |
| A stable, B fails, C becomes stable | A |
| C stable, D becomes stable | C |
| A deploy interrupted before or after the switch | unchanged, then the last stable release |

`stop.lock` and `deploy.lock` belong to the deploy's process. If the deploy dies at any
point (phone restart, killed shell), both go with it. Before the switch the supervisor
then starts the unchanged `current` again, and the next run of the same command goes
on. Neither the supervisor nor Aadi ever inherits either lock.

## Status

```sh
npm run deploy -- --status        # Mac
sh ~/aadi/current/scripts/phone/deploy.sh --status   # phone
```

It shows the last deploy's kind, sha, the release it replaced, `last_stable`, stage,
stage times, backup, reason and recovery steps. It also shows whether a deploy holds the lock, the `current` and `previous`
releases, the supervisor (running, held or stopped, and why), the Aadi PID, and the
heartbeat (sha, PID, `getUpdates` count, time).

## When a deploy fails

The deploy writes `failed` with the reason and prints the recovery. In every case the
retry is the same command, `npm run deploy -- <sha>`.

- **Before the switch** (free space, build, dependencies, schema, the stop, the backup or the release check): nothing was switched, so `current` is the release Aadi ran.
  - If Aadi was not stopped yet, it keeps running.
  - If it was, the supervisor starts it again as soon as the deploy exits. This is not a rollback: nothing changed.
- **After the switch** (not ready, or not stable): `current` points at the new release, which did not prove itself. The deploy writes `supervisor/hold`, so nothing restarts, and the owner decides:
  - keep it: `npm run deploy -- --resume` releases the hold and starts `current`;
  - go back: `npm run deploy -- --rollback --yes` (below);
  - deploy again, the same or a fixed commit: `npm run deploy -- <sha>`. `previous` stays the last stable release.
- **Aadi did not exit** within `SHUTDOWN_TIMEOUT_S + EXIT_GRACE_S` and reports no write in flight: the deploy stops before the switch. Aadi is not killed; it goes on draining, and the supervisor starts it again once it has exited. Look at `shared/logs/aadi.log`. While it reports a write in flight the deploy keeps waiting.
- **Supervisor stopped after crashes**: `shared/supervisor/stopped` and `shared/logs/supervisor.log` say why. Fix the cause; the next deploy, `--resume` or `--rollback` starts it again.

## Unresolved external writes

A write is unresolved while its provider outcome (sent, created, or rejected) is unknown.
Telling the owner "I can't confirm this, I won't retry" does not settle it, and nothing
in Aadi or the deploy ever deletes or retries one. The only change is from "in flight"
to "unknown" once nothing can still be running it (a command's `sending` becomes
`unconfirmed` when Aadi starts; a schedule's `sending` becomes `failed` with its claim),
and it stays unresolved.

Unresolved writes are history: they do not block a deploy, a rollback or the migration.
What a deploy needs is proof that the release it is about to start keeps them and will
not run any of them again. `src/release_check.ts` gives that proof, run by that release
on a throwaway copy of the database after the stop:

```sh
AADI_DB_PATH=<copy> node releases/<sha>/dist/release_check.js
```

Opening the copy runs the release's own schema check and migrations. The check then
lists every unresolved write, and asks the release's own claim functions, the ones its
senders take before Gmail or Calendar, whether each could run again. Every answer is
rolled back. It prints the count, a count per table, and the first 20 writes; the deploy
log and `unresolved_writes` in `deploy-state.json` show them. It exits 0 when every one
is refused, 3 when the release would repeat one (the deploy stops before the switch and
names it), and anything else when it cannot open the database.

| Table | Unresolved | What refuses it in the next release |
|---|---|---|
| `uncertain_external_writes` | every row: a Gmail or Calendar write still unresolved at a shutdown cap | a record only. Nothing in Aadi reads it to run anything. |
| `scheduled_sends` | `sending`; `failed` with a `claimed_at` (the outcome stayed unknown) | never due again; the send claim is taken only from `scheduled`; for a draft-bound one, the draft's delivery claim refuses every route to that draft (another schedule, his tap). |
| `sales_sequence_steps` | `sending`, also in a sequence stopped as `send_unconfirmed` | the step claim is taken only from `planned`. |
| `command_sends` | `sending`, `unconfirmed`; `awaiting_approval` with no card (the stop cut off its draft's creation) | the command's unique key stays taken. A command waiting on its Send card is `awaiting_approval`, and one whose cards all closed with nothing sent and no delivery attempt unresolved is `not_sent`: neither is an external write, so neither is listed (B06). When Aadi starts, a `sending` claim with no card, or an `awaiting_approval` one whose card was never saved, becomes `unconfirmed` and he is told once. |
| `unconfirmed_draft_deliveries` | every row | the draft's delivery claim answers `unconfirmed`. |

Telegram updates are protected the same way: a handled update is recorded in
`processed_messages`, so one redelivered after a restart is not handled twice.

To settle one, check Gmail Sent or the calendar yourself; nothing needs settling for a
deploy. Rows stay as the record of what Aadi could not confirm.

## Rollback (owner-authorized only)

```sh
npm run deploy -- --rollback        # states the plan, does nothing
npm run deploy -- --rollback --yes  # does it
```

It refuses, changing nothing, when there is no complete previous release, or when the
database's schema version is not in the previous release's `supportsSchemaVersions`.

Otherwise it runs the same steps as a deploy (f to j), with `previous` as the target:
stop Aadi gracefully, back up, let the previous release check the copy, point `current`
at it, wait for readiness and stability. It never changes the database. Nothing else
ever rolls back.

## Schema versions

`package.json` declares, for each release:

```json
"aadiRelease": { "schemaVersion": 1, "supportsSchemaVersions": [0, 1] }
```

At startup, before any migration, Aadi refuses to open a database whose `user_version`
is not in `supportsSchemaVersions`. After its migrations it records `schemaVersion` (it
never lowers it). The B07 candidate supports versions 0, 1 and 2 and records version 2. Its additive inbox migration changes who acknowledges and resumes accepted Telegram work. PR #57 declares versions 0 and 1 only. After migration, the compatibility check refuses that rollback. A compatible release must honor pending inbox, delivery and external-write claims.

When a change would break an older release, bump `schemaVersion` and leave the old
version out of `supportsSchemaVersions` where it no longer applies. Examples are a
dropped or renamed column, or a changed meaning. Rollback then refuses rather than
start a release that cannot read the data.

## Progress monitoring on the phone

The observer samples the current PID's heartbeat every 30 seconds. Two consecutive stale-poll observations request a reconnect with SIGUSR2. Repeated connectivity failures or a Telegram Retry-After produce a local incident entry and use application backoff. A sustained stale event loop can request one graceful SIGTERM when the last snapshot shows zero external writes. The current process rechecks actual in-flight ownership during drain. A persistent provider write holds the drain. The existing supervisor crash limit still applies. Incident transitions appear in the shared supervisor log even when Telegram is unavailable. With a PR #57 supervisor still running, the new release starts the same observer for its own PID.

## Graceful shutdown (what Aadi does on SIGTERM, SIGINT or SIGHUP)

1. **Polling stops and no new turn starts.** The poll request is aborted and the worker stops claiming new rows. SQLite retains accepted queued updates for the next process. Telegram can redeliver a batch whose new offset it has not seen. The unique inbox identity absorbs that replay.
2. **Background work starts no new external write.** This covers schedulers, background jobs, scheduled sends, sequence steps, meeting and pre-brief jobs, and delegated workflows. Every Gmail and Calendar write goes through one gate in `createGoogleClient`. It decides by operation, not by HTTP method alone: Calendar `freebusy.query` is sent as POST but only reads, so it is never tracked, refused or recorded as uncertain. Any other POST is a write. Once the drain begins, a write outside the running turn is refused before it is sent. Job loops also check before they claim anything.
   - **A refusal is a postponement, not a failure.** Nothing reached Google. Each sender holding a claim checks for the gate's refusal (`ExternalWritesClosedError`) before it reads any status, and puts its claim back exactly as it was. That covers scheduled sends (also when claimed through the draft-delivery claim), command sends, sequence steps and a tapped draft send. The time, request, retry state and failure count are unchanged. A scheduled send or sequence step is not reported as failed: the next process sends it once on its original schedule. A command or a tapped Send in a turn cut off at the deadline answers "Not sent: Aadi is restarting, so nothing went out", and the draft stays pending.
   - **A confirmed Gmail rejection is settled, not left open.** Gmail answered and refused it, so nothing went out. A schedule's claim becomes `failed` with no claim, in one statement for that attempt only. This holds whether the scheduled worker or his tap on the draft's Send took the claim; a tap also clears its unconfirmed-delivery record in the same transaction. It is never retried by itself: he is told, the task stays open, and his own tap on the draft's card may still send it. A `failed` row with no claim delivered nothing, so it is not unresolved.
   - **An unknown outcome is never released.** If Gmail took the request and did not answer, the claim stays and nothing is retried. Every release check lists it and shows it refused (see "Unresolved external writes").
   - The refusal also carries HTTP 423, so any code that does not check for it still treats it as never sent, never as unknown.
3. **The current turn may finish**, including its own sends, until the deadline.
4. **The cap covers ordinary work only.** `SHUTDOWN_TIMEOUT_S` caps the turn and the job runs.
   - At the deadline, or as soon as ordinary work has finished, write admission closes for good. No write may start after that, the abandoned turn's included. It gets the same 423 refusal before anything is sent.
   - The admission check and the in-flight registration are one synchronous step, and admission closes inside the deadline timer itself. So every write either is already tracked or is refused.
   - An external write in flight is never abandoned: shutdown waits until it resolves or hits its own request timeout (Google: 30 s).
   - Each Google write is recorded in `uncertain_external_writes` before provider admission. A known result clears the provisional record. An interrupted or ambiguous result remains available for reconciliation alongside its domain claim.
   - After the last write settles, shutdown yields so callers can record their outcomes, then checks again. That final check, the report and the exit run with no `await` in between.
5. **Refreshed Google tokens.** A token save still running after the last write is finished before exit (up to 10 s). Each save replaces the file atomically, so a process stopped at any moment leaves the previous token file whole.
6. **Shutdown files.** `shared/shutdown-state.json` shows the writes in flight while it runs. `shared/shutdown-report.json` is written before exit 0; the deploy reads it.
   - The report lists: writes still in flight at exit; uncertain writes recorded; uncertain writes that could **not** be recorded; every record that failed to be written or cleared; and writes refused after admission closed.
   - It says `clean` only when the first three are empty and no record failed.
   - The deploy requires the report for the PID it stopped with no write in flight at exit. That is what a safe stop means. The other lists are history: the deploy prints their counts and keeps the report in `shared/backups/`.

The supervisor and the deploy only ever send `SIGTERM`.

## Supervisor

`scripts/phone/supervise.sh` runs in tmux session `aadi`. It runs
`node ~/aadi/current/dist/index.js` and starts it again when it exits.

- **One instance.** It holds `supervisor/supervisor.lock`; a second supervisor exits at once.
- **One app.** Before each start it checks that the recorded PID is gone. It never starts a second Aadi, or one while the old one is still shutting down.
- **Deploys.** While a deploy holds `supervisor/stop.lock` it starts nothing, and an exit is intentional, never a crash. It takes the same lock for each start, so a deploy either sees that start or prevents it. The lock goes with the deploy's process, so an interrupted deploy never leaves Aadi stopped.
- **Hold.** While `supervisor/hold` exists (written only when a switched release failed to prove itself) it starts nothing.
- **Crash limit.** After `CRASH_LIMIT` crashes within `CRASH_WINDOW_S` it writes `supervisor/stopped` with the reason and exits.

A deploy, `--resume` and `--rollback` start it when it is not running. The boot script
(`scripts/phone-boot.sh`, below) and `npm run phone:resume` start it too. `npm run phone:pause`
closes the tmux session, and Aadi shuts down gracefully on the hangup; the next deploy
starts it again.

## Boot

Termux:Boot starts the phone's services after a reboot. The only file it may find is
`~/.termux/boot/start-aadi.sh`, a copy of `scripts/phone-boot.sh`.

```
~/.termux/
  boot/start-aadi.sh     the only file here (scripts/phone-boot.sh)
  boot-logs/             boot.log (rotated once to boot.log.1 at 1 MB)
  tailscale-reconnect.lock        held by the one managed reconnect loop for its whole life
  boot-backups/<time>.<random>/   what an install replaced or moved out of boot/
  boot-staging/          install.lock, one mktemp file per install, the Mac's upload.<random>/
```

On every boot, `start-aadi.sh`:

1. Takes the Termux wake lock and starts `sshd` (unless it already runs). SSH never waits for the network or for Aadi.
2. Waits 20 s, sends Tailscale `CONNECT_VPN` and opens its main activity, as before.
3. Makes sure one managed reconnect loop sends `CONNECT_VPN` every 10 minutes. The loop holds `~/.termux/tailscale-reconnect.lock` (`flock`) for its whole life. If a process already holds it, nothing is started. Otherwise one loop is started and the lock is checked again: "started" is logged only once something holds it. A loop that finds the lock taken waits 5 s and exits, so there is never a second one. The lock is not in the log folder, so a logging failure cannot stop the loop. Without `flock` it starts none and logs why. `start-aadi.sh --reconnect-loop` does only this step; the installer uses it.
4. Starts `~/aadi/current/scripts/phone/supervise.sh` in tmux session `aadi`, unless that session already exists. It then waits up to 20 s for `~/aadi/shared/supervisor/supervisor.pid` to name a live `supervise.sh`. The supervisor's own lock still keeps it to one instance, and the supervisor starts Aadi.

**Every result is checked, not assumed.** The log records:
- the exit status of the wake lock, sshd, `CONNECT_VPN` and the main activity;
- whether an sshd process exists afterwards (from `/proc`);
- whether the reconnect lock is held;
- whether the supervisor is live.

The `CONNECT_VPN` line says whether Android accepted the intent, not whether the VPN connected. The last line says whether every service started, and the exit status is non-zero if any did not.

**Logging is best effort.** The script picks one sink up front: `boot.log`, but only if the folder can be created and the file opened. A failed rotation just keeps appending. Otherwise it uses stderr, and failing that `/dev/null`. Every command writes through that one already-open descriptor. A redirection that cannot be opened would make the shell skip the command, so this is what keeps a logging failure from stopping the wake lock, sshd, Tailscale or the supervisor. If the redirection fails anyway, the script falls through to the next sink and runs, rather than exiting. `SIGPIPE` is ignored, so a closed stderr pipe cannot kill it.

There is no fallback to the old `~/aadi-agent` folder. Its database is older than
`~/aadi/shared/aadi.db`, so starting it would answer from stale state and could repeat
writes. If `~/aadi/current` has no `supervise.sh` or `dist/index.js`, or tmux is missing,
the script logs `ERROR: ... Aadi was NOT started` and exits non-zero. sshd and Tailscale
are already up, so the phone stays reachable, and `npm run deploy -- <sha>` repairs it.
The database location (`~/aadi/shared/aadi.db`), SSH (port 8022) and Tailscale behave as
before.

### Installing it

```sh
npm run phone:install-boot                    # Mac
npm run phone:install-boot -- --move-unknown  # also move entries it does not know
```

The Mac checks the repo's `scripts/phone-boot.sh` (`sh -n`), refuses one that still starts
`~/aadi-agent`, and prints the diff against the phone's copy. It uploads the script and
`scripts/phone/install-boot.sh` into a fresh `mktemp -d` folder,
`boot-staging/upload.<random>/`, runs the installer there, and removes the folder
afterwards whatever the outcome. The migration runs the same `install-boot.sh` on the
release's `scripts/phone-boot.sh` (below). `install-boot.sh`:

1. Refuses, changing nothing in `boot/`, when any of these hold:
   - `flock`, `sha256sum`, `mktemp`, `df` or `awk` is missing;
   - `boot-staging/` and `boot/` are not on one filesystem, so the final rename would not be atomic;
   - another install holds `boot-staging/install.lock` for more than 30 s.
2. Holding that lock, it copies the source into its own `mktemp` file in `boot-staging/`, so two installs, or an interrupted one, never share a staging file. It checks the copy's sha256 against the one the caller computed, then `sh -n` and the `~/aadi-agent` guard. A failed copy (for example a full disk) is a refusal. The staging file is removed on every exit, including a hang-up or interrupt.
3. It looks at every entry in `boot/`, dotfiles included. Any entry it does not know refuses the install before anything changes, unless `--move-unknown` is given.
4. It stops legacy reconnect loops (below) before anything in `boot/` changes.
5. Leftovers of earlier installs are moved to a new `boot-backups/<time>.<random>/`: `start-aadi.sh.*` (such as `start-aadi.sh.bak.<time>` or the migration's old `start-aadi.sh.new`) and the old `tailscale-am.log`.
6. If the installed `start-aadi.sh` is a regular file with the same sha256, it is left as it is, with no backup. Otherwise the old one is copied into the backup folder, then the staged file replaces it with one `mv` (a rename on one filesystem), with `sync` before and after. A reboot at any moment sees either the whole old file or the whole new one. A failure after a change says what was already moved and where. Running it again goes on from there.
7. It verifies the result: `start-aadi.sh` is a regular file with the expected sha256, and `boot/` holds nothing else.
8. On Termux, it runs the verified `start-aadi.sh --reconnect-loop`, with its own lock and any caller's lock closed, so exactly one managed loop runs. One is started if none holds the lock, and an existing one is left alone, also on every repeat install. Then it checks that no legacy loop runs. If the loop cannot be confirmed, the install exits non-zero and says so. The boot file stays installed, and the next boot starts the loop too.

Running it again with nothing changed prints "Nothing changed" and changes nothing in
`boot/` or `boot-backups/`.

#### Legacy reconnect loops

Boot scripts before the release layout started this loop once per boot file, including
each `.bak` copy:

```sh
nohup sh -c "AM=... LOG=\"$HOME/.termux/boot/tailscale-am.log\" while true; do sleep 600; ...CONNECT_VPN loop...; done" &
```

Each one appends to `~/.termux/boot/tailscale-am.log` by path every 10 minutes. Moving
that log while a loop runs only gets it re-created in the boot folder, where Termux:Boot
would run it. `install-boot.sh` therefore:

1. Reads every `/proc/<pid>/cmdline` and treats a process as a legacy loop only when all of these hold:
   - its arguments are exactly `sh` (or `.../sh`), `-c` and one script;
   - the script assigns `LOG="<boot folder>/tailscale-am.log"`;
   - the script contains `while true; do`, `sleep 600`, `CONNECT_VPN loop` and `com.tailscale.ipn.CONNECT_VPN`.
2. Refuses, signalling nothing, if any other process names the boot folder in its arguments, so a process it cannot classify is never guessed at. Such a process could be a boot script still running in the minute after boot, a variant loop, or a loop run through a different launcher.
3. Sends each legacy loop `SIGTERM`, after checking its arguments again so a reused PID is never signalled. It then waits up to 10 s until each PID is gone or no longer matches (a zombie counts as gone). If any still runs, it refuses before anything in `boot/` changes. It never sends `SIGKILL`.
4. Scans again, refusing if a legacy loop or another process naming the boot folder appeared, and only then moves the log.

Nothing else is signalled: not sshd, Tailscale, tmux, the supervisor, Aadi, the managed
loop (its arguments name neither the boot folder nor that log), nor the legacy loop's own
`sleep 600` child. That child writes nothing and ends within 10 minutes. An `am` the loop
was running at that moment finishes writing to the log it already has open, wherever it
was moved. Without a readable `/proc` (never the case on Termux), it refuses if `boot/`
shows any trace of the legacy loop: `tailscale-am.log`, or a boot file mentioning it.

### Starting Aadi by hand

`npm run phone:resume` starts `~/aadi/current/scripts/phone/supervise.sh` in tmux session
`aadi`, unless the session exists. Like the boot script, it has no fallback to
`~/aadi-agent`. It refuses, starting nothing, when tmux is missing or `~/aadi/current` has
no `supervise.sh` or `dist/index.js`, and it says so when `supervisor/hold` is set.

### Why removing the execute permission is not enough

Earlier installers kept their backups next to the script, as
`~/.termux/boot/start-aadi.sh.bak.<time>`, and logged Tailscale to
`~/.termux/boot/tailscale-am.log`. Termux:Boot's `BootReceiver` (termux-boot `a8493bd`)
lists every entry of `~/.termux/boot/`, sorts the names, skips only directories, and
schedules each regular file as its own job. Before it schedules a file it calls
`ensureFileReadableAndExecutable`, which sets the execute bit again when it is missing.
So `chmod -x start-aadi.sh.bak.*` lasts only until the next boot. Then each old backup
runs next to the current script: an old one starts the `~/aadi-agent` loop on its stale
database, and each one starts another Tailscale reconnect loop. Renaming does not help
either, because the name is not checked; `.bak`, `.old` and `.disabled` files all run.

The only reliable way to disable a boot file is to move it out of `~/.termux/boot/`.
That is why backups, staging and logs now live beside it, never in it.

## Migration (one time)

`scripts/phone/migrate-to-releases.sh` moves the phone from `~/aadi-agent` (7bc7704, run
by the old `while true; npm start` loop) to this layout. One command, run again after any
refusal, failure or interruption:

```sh
npm run deploy -- --migrate <sha>
```

7bc7704 cannot drain its writes or report them: on SIGTERM it stops polling but never
exits. So the migration never stops it. Waiting for evidence it cannot give would
require this very code to be on the phone first. The owner stops it once instead, at a
quiet moment, exactly as every deploy before this layout did:

1. **One-time owner step:** with no message of yours being handled and no scheduled send or sequence step due in the next minutes, run `npm run phone:pause`. It closes tmux session `aadi`, and the hangup ends the old loop and Aadi.
2. `npm run deploy -- --migrate <sha>`. While anything of the old Aadi runs, it refuses, touching nothing, and names this step. Otherwise:
   1. It takes `deploy.lock` for the whole run, and builds `releases/<sha>` (reused if already built).
   2. It installs the release-aware boot script with `install-boot.sh` (see "Boot"). It compares the installed file's sha256 with the release's `scripts/phone-boot.sh`, not merely whether it mentions the supervisor. The old script and every leftover boot file go to `~/.termux/boot-backups/`, and the install is refused if `boot/` holds anything unknown. After that, no reboot can start the old folder on its older database. Before the switch a reboot starts no Aadi at all.
   3. It copies every runtime file and compares checksums: `.env*`, the Google credential and token files, the heartbeat, and the old deploy result files. The originals are kept.
   4. It moves `aadi.db` only through SQLite's backup API, then compares `integrity_check` and the row count of every table. A hot journal left by the stop is recovered by SQLite first, as the old Aadi's next start would. A copy from an earlier attempt of an older database is set aside as `aadi.db.unused-<time>`, never deleted.
   5. The release checks a copy of the database, as in a deploy: unresolved writes are reported, and it refuses only if the release would repeat one.
   6. It points `current` at the release, starts the supervisor, and requires the same readiness and stability as a deploy. If either fails, it holds the supervisor; run it again to retry the start. Nothing rolls back.

The outbox and pending operations are database rows, so they move with the database;
Telegram redelivers any update the old process had not confirmed. `~/aadi-agent` is never
deleted or modified, except for a `MOVED-TO-RELEASE-LAYOUT.txt` note and SQLite's own
journal recovery. Once the new Aadi has run, its database is newer than the old folder's.

## /build

`/build` still runs a Cursor agent, opens a PR, waits for checks and merges through the
existing owner-authorization flow (the Deploy tap, or `AUTO_DEPLOY` without protected
areas). It no longer deploys. It used to run `scripts/phone-self-deploy.sh` on the
phone, which deployed the `main` branch head through the GitHub API and needed GitHub
credentials on the phone. Now, after the merge, it tells the owner the exact Mac command
for the merge commit: `npm run deploy -- <merge sha>`. That command checks
`origin/main` and uses the same lock and `deploy.sh`. A build without a merge commit
gets no command. `/build` undo reverts on GitHub and likewise does not deploy.

## Runtime-file inventory

Everything Aadi reads or writes in its folder lives in `~/aadi/shared/` (the data
folder). None of it ever lives inside a release.

| File | Written by | Notes |
|---|---|---|
| `.env` (+ `.env.bak*`, `.env.phone` if present) | owner | Configuration and secrets. Read from the data folder at startup. |
| `google-credentials.json` | owner / `npm run google:auth` | OAuth client. |
| `google-token.json`, `google-token-work.json` | Aadi (token refresh), `google:auth` | Rewritten whenever Google refreshes a token, atomically (temp file, fsync, rename), keeping the refresh token. |
| `aadi.db` (+ `aadi.db-journal` while writing) | Aadi | All state, including the outbox: scheduled sends, sequence steps, command sends, pending cards, uncertain writes. No WAL, so no `-wal`/`-shm`. |
| `.aadi-heartbeat` | Aadi | UTC heartbeat, release, PID, completed poll count, poll state and retry time, active update and phase, oldest queue entry, last delivery acknowledgement, scheduler progress, event-loop lag, writes and shutdown state. |
| `shutdown-state.json`, `shutdown-report.json` | Aadi | Graceful-shutdown progress and result. |
| `.aadi-deploy-result.json` | old `/build` deploy | Read once at startup. Nothing writes it now. |
| `.aadi-merge.json`, `.aadi-pr.json` | old `phone-self-deploy.sh` | Obsolete. Copied by the migration only to keep them. |
| `.migrated-from` | migration | The sha256 of the old `aadi.db` that `aadi.db` was copied from. |
| `backups/` | deploy | Pre-deploy database backups and the shutdown report of every stop. |
| `logs/` | supervisor, deploy | `aadi.log`, `supervisor.log`, deploy logs. Not rotated yet. |
| `supervisor/` | supervisor, deploy | `supervisor.lock`, PIDs, `stop.lock`, `hold`, `stopped`. |

**Read-only, from the release folder:** `prompts/system.md`, `prompts/agents/*.md`,
`docs/sales_facts.md` (added sales facts live in the database), `package.json`
(`aadiRelease`), `RELEASE_SHA` and `VERSION`.

**Outside both folders:** temporary voice, document, backup and speech files in the
system temp folder, deleted after use. The boot script, its log and its backups live
under `~/.termux/` (see "Boot").
