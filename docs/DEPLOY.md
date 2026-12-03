# Deploying Aadi

Aadi runs on the Android phone (Termux). A deploy puts **one exact commit that is on
`origin/main`** on the phone:

- The Mac pushes that commit over SSH; the phone never needs GitHub credentials.
- The phone builds the commit into its own release folder while the running Aadi keeps working.
- The phone then stops Aadi gracefully, backs up the database, switches a link and starts the new release.

Nothing in the deploy rolls back or restarts on its own, and nothing ever sends `SIGKILL`.

## Layout on the phone

```
~/aadi/
  shared/                AADI_DATA_DIR: every runtime file (inventory below)
    .env, google-*.json, aadi.db, .aadi-heartbeat, shutdown-*.json
    backups/             pre-deploy database backups (SQLite backup API, integrity-checked)
    logs/                aadi.log, supervisor.log, deploy-<sha>-<time>.log
    supervisor/          supervisor.lock, supervisor.pid, app.pid, hold, intent, stopped
  releases/<sha>/        one build per commit: git archive + node_modules + dist/
  current  -> releases/<sha>   what the supervisor starts
  previous -> releases/<sha>   what current pointed to before the last switch
  repo.git/              bare repository the Mac pushes exact commits to
  deploy.lock            exclusive deploy lock (flock)
  deploy-state.json      the last deploy, stage by stage
  settings.env           optional overrides of the settings below
  deploy-tools/<sha>/    the deploying commit's own scripts/phone, extracted from repo.git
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
| `KEEP_RELEASES` | 3 | Releases kept on disk. current, previous and a release being built are always kept. |

The supervisor passes these to Aadi, so Aadi's own shutdown cap is the same
`SHUTDOWN_TIMEOUT_S`.

## Deploy

On the Mac, from the repository:

```sh
npm run deploy -- <sha>
```

The Mac script:

1. Reports the phone's current `deploy-state.json` first. If a deploy is already running, it follows that deploy instead of starting another.
2. Runs `git fetch origin main` and refuses anything that is not a commit on `origin/main`. Branch names, tags and unmerged commits are all refused.
3. Pushes exactly that commit to `~/aadi/repo.git` (ref `refs/deploys/<sha>`) over the SSH settings in `scripts/phone-host.sh`. It sends git objects only, never any other file.
4. Extracts that commit's own `scripts/phone/` from `repo.git` and starts `deploy.sh <sha>` detached on the phone (`nohup`).
5. Streams the phone's log. If the SSH session drops, the deploy goes on. Run the same command again: it reports the state first, then follows the running deploy.

On the phone, `scripts/phone/deploy.sh <sha>` runs these steps in order. After each stage
it writes `deploy-state.json` durably (temp file, fsync, rename) with the sha, a time per
stage, the backup path and, on failure, the reason and the recovery steps.

| Step | Stage written |
|---|---|
| a. Take `deploy.lock` (`flock -n`). It refuses if the lock is held. It also refuses if the last deploy is unfinished or failed, printing that state, unless `--retry` is given. It never starts over blindly. | `started` |
| b. `git archive <sha>` into `releases/.build-<sha>-<pid>/`, and write `RELEASE_SHA`. | |
| c. Dependencies: copy `node_modules` from the current release only if the `package-lock.json` hash, `node -v` and platform-arch all match. Otherwise run `npm ci` in the new folder. npm never runs in, and nothing modifies, the running release. | |
| d. `npm run build` (esbuild, `src/` → `dist/`). Steps c and d run under `env -i` with only `HOME`, `PATH`, `TMPDIR`, `LANG` and Termux's own variables: no `.env` value, no data folder, no credential path. The folder is renamed to `releases/<sha>` only after the build succeeds. | `built` |
| e. Read the database schema version (`PRAGMA user_version`). Refuse if the release's `aadiRelease.supportsSchemaVersions` does not include it. | |
| f. First, while Aadi still runs, refuse if any write is unresolved (below): every `uncertain_external_writes` record, and any claim older than the running process. Aadi is untouched if this refuses. Then hold the supervisor, write `supervisor/intent` naming the PID, and send `SIGTERM`. Wait for Aadi to exit, and require a `shutdown-report.json` for that PID that says `clean`. Then check every unresolved write again, whatever its age. | `quiesced` |
| g. Back up `aadi.db` with SQLite's backup API to `shared/backups/aadi-pre-<sha7>-<time>.db`, then run `integrity_check` on the copy. Any failure stops the deploy. | `backed-up` |
| h. `previous` → the old target, then `current` → `releases/<sha>`, each swapped atomically (`ln -sfn` + `mv -T`). Release the hold; the supervisor starts the new release. | `switched`, `starting` |
| i. Readiness within `READY_TIMEOUT_S`: the heartbeat names exactly `<sha>` and the supervisor's PID, counts at least one completed `getUpdates`, and is advancing. Then the same PID must stay up for `STABLE_WINDOW_S`. | `ready`, `stable` |
| j. Prune releases down to `KEEP_RELEASES`. Never deleted: current, previous, or a `.build-*` folder whose builder is alive. | |
| k. Write `VERSION` into the release, then release the lock. | |

## Status

```sh
npm run deploy -- --status        # Mac
sh ~/aadi/current/scripts/phone/deploy.sh --status   # phone
```

It shows the last deploy's kind, sha, stage, stage times, backup, reason and recovery
steps. It also shows whether a deploy holds the lock, the `current` and `previous`
releases, the supervisor (running, held or stopped, and why), the Aadi PID, and the
heartbeat (sha, PID, `getUpdates` count, time).

## When a deploy fails

- **Before the stop** (build, dependencies or schema): Aadi was never touched and keeps running the old release. Fix the cause, then run `npm run deploy -- <sha> --retry`.
- **At or after the stop**: the deploy stops. It leaves the supervisor **held**, so nothing restarts, writes `failed` with the reason, and prints exact recovery steps:
  - **Not switched yet** (an unclean shutdown, a write still uncertain, or a backup failure). `current` still points at the old release.
    - Start it unchanged: `npm run deploy -- --resume`. This releases the hold; the supervisor starts `current`.
    - Retry the deploy: `npm run deploy -- <sha> --retry`.
  - **Switched** (not ready, or not stable). `current` points at the new release; the old one is `previous`.
    - Keep the new one: `npm run deploy -- --resume`.
    - Go back: `npm run deploy -- --rollback --yes` (below).
    - Retry: `npm run deploy -- <sha> --retry`.
- **A write is unresolved**: the deploy names each one (table, reference, time). Neither a restart, `--resume` nor `--retry` clears it; it blocks every deploy and rollback until it is resolved. See "Unresolved external writes" below.
- **Aadi did not exit** within `SHUTDOWN_TIMEOUT_S + EXIT_GRACE_S` and reports no write in flight: the deploy reports it and stops. Aadi is not killed. Look at `shared/logs/aadi.log`. If it has a write in flight, the deploy keeps waiting.
- **Supervisor stopped after crashes**: `shared/supervisor/stopped` and `shared/logs/supervisor.log` say why. Fix the cause, then start the supervisor again (below).

## Unresolved external writes

A write is unresolved while its provider outcome (sent, created, or rejected) is unknown.
Telling the owner "I can't confirm this, I won't retry" does not settle the outcome, so it
never unblocks a deploy. A row passes only in a state that records the outcome itself.

The deploy never filters by when a process started, so restarting Aadi, `--resume` and
`--retry` never hide a row. Nothing in the deploy deletes, changes or retries a record.

| Table | Blocks (outcome unknown) | Passes (outcome recorded) |
|---|---|---|
| `uncertain_external_writes` | every row | none. Nothing in Aadi reads or reconciles this table. |
| `scheduled_sends` | `sending`; `failed` with a `claimed_at`: a stale claim moved there with "I can't confirm this went out", a failure whose outcome is unknown, or a row from before Gmail rejections were settled. Aadi itself treats all of them as unconfirmed. | `sent`; `failed` with no claim (it never reached Gmail, or Gmail answered and refused it); `scheduled`, `held`, `cancelled`. |
| `sales_sequence_steps` | `sending`, including in a sequence stopped as `send_unconfirmed` (stopping leaves the step `sending`). | `sent` (with Gmail's id, also when recovered from Sent mail); `planned` (a rejected send is released back); `blocked`, `skipped`. |
| `command_sends` | `sending`; `unconfirmed` (Gmail or Calendar did not answer; the key only blocks a retry). | `sent`. A rejected write deletes its claim. |
| `unconfirmed_draft_deliveries` | every row. It is written before the send and cleared on a rejection, or in the same transaction that records the delivery, so a row left behind is an attempt with no recorded outcome. | none |

Before stopping Aadi the deploy already refuses on every blocking row, except a live
claim (`sending`, or a draft delivery row) made since the running process started: that
may be a write in flight now, so it is checked again after the stop.

To resolve one, first check Gmail Sent or the calendar yourself. Then:

- **`uncertain_external_writes`**: once you know what happened (and have fixed it by hand if needed), remove the record. List and remove from the phone:
  ```sh
  cd ~/aadi/current && node -e 'const D=require("better-sqlite3");const d=new D(process.argv[1]);console.table(d.prepare("SELECT * FROM uncertain_external_writes").all())' ~/aadi/shared/aadi.db
  cd ~/aadi/current && node -e 'const D=require("better-sqlite3");const d=new D(process.argv[1]);console.log(d.prepare("DELETE FROM uncertain_external_writes WHERE id = ?").run(process.argv[2]).changes)' ~/aadi/shared/aadi.db '<id>'
  ```
- **Claim tables**: Aadi has no command that records a checked outcome, and the deploy reads these tables only.
  - A stale scheduled send moves from `sending` to `failed` on its own; it still blocks, because the outcome is still unknown.
  - A sequence step moves to `sent` only when its sequence is next scanned and the follow-up is found in Sent mail.
  - Anything else needs a hand edit once you know the outcome. Make it the state that records what you found: `sent` if it went out. If it did not go out, use the state of a write that never started (`failed` with `claimed_at` cleared, a step back to `planned`, or the `command_sends` or `unconfirmed_draft_deliveries` row deleted). That last kind of edit lets Aadi send it again later, so make it only when you are sure nothing went out.

## Rollback (owner-authorized only)

```sh
npm run deploy -- --rollback        # states the plan, does nothing
npm run deploy -- --rollback --yes  # does it
```

It refuses in these cases (and changes nothing):

- there is no complete previous release;
- the supervisor is not running;
- an external write is unresolved (exit 8; see below);
- the database's schema version is not in the previous release's `supportsSchemaVersions`.

Otherwise it runs the same steps as a deploy, with `previous` as the target:

1. hold the supervisor, stop Aadi gracefully and confirm the shutdown;
2. take a backup;
3. point `current` at the previous release and start it;
4. wait for readiness and stability.

It never changes the database.

## Schema versions

`package.json` declares, for each release:

```json
"aadiRelease": { "schemaVersion": 1, "supportsSchemaVersions": [0, 1] }
```

At startup, before any migration, Aadi refuses to open a database whose `user_version`
is not in `supportsSchemaVersions`. After its migrations it records `schemaVersion` (it
never lowers it). Today's migrations are all additive, so version 1 supports 0 and 1.

When a change would break an older release, bump `schemaVersion` and leave the old
version out of `supportsSchemaVersions` where it no longer applies. Examples are a
dropped or renamed column, or a changed meaning. Rollback then refuses rather than
start a release that cannot read the data.

## Graceful shutdown (what Aadi does on SIGTERM, SIGINT or SIGHUP)

1. **Polling stops and no new turn starts.** Telegram polling stops. An update that arrives during the drain is not confirmed, so Telegram delivers it again to the next process.
2. **Background work starts no new external write.** This covers schedulers, background jobs, scheduled sends, sequence steps, meeting and pre-brief jobs, and delegated workflows. Every Gmail and Calendar write goes through one gate in `createGoogleClient`. It decides by operation, not by HTTP method alone: Calendar `freebusy.query` is sent as POST but only reads, so it is never tracked, refused or recorded as uncertain. Any other POST is a write. Once the drain begins, a write outside the running turn is refused before it is sent. Job loops also check before they claim anything.
   - **A refusal is a postponement, not a failure.** Nothing reached Google. Each sender holding a claim checks for the gate's refusal (`ExternalWritesClosedError`) before it reads any status, and puts its claim back exactly as it was. That covers scheduled sends (also when claimed through the draft-delivery claim), command sends, sequence steps and a tapped draft send. The time, request, retry state and failure count are unchanged. A scheduled send or sequence step is not reported as failed: the next process sends it once on its original schedule. A command or a tapped Send in a turn cut off at the deadline answers "Not sent: Aadi is restarting, so nothing went out", and the draft stays pending.
   - **A confirmed Gmail rejection is settled, not left open.** Gmail answered and refused it, so nothing went out. A schedule's claim becomes `failed` with no claim, in one statement for that attempt only. This holds whether the scheduled worker or his tap on the draft's Send took the claim; a tap also clears its unconfirmed-delivery record in the same transaction. It is never retried by itself: he is told, the task stays open, and his own tap on the draft's card may still send it. A `failed` row with no claim delivered nothing, so the deploy's write check passes it.
   - **An unknown outcome is never released.** If Gmail took the request and did not answer, the claim stays, nothing is retried, and the deploy's write check refuses on it (see below).
   - The refusal also carries HTTP 423, so any code that does not check for it still treats it as never sent, never as unknown.
3. **The current turn may finish**, including its own sends, until the deadline.
4. **The cap covers ordinary work only.** `SHUTDOWN_TIMEOUT_S` caps the turn and the job runs.
   - At the deadline, or as soon as ordinary work has finished, write admission closes for good. No write may start after that, the abandoned turn's included. It gets the same 423 refusal before anything is sent.
   - The admission check and the in-flight registration are one synchronous step, and admission closes inside the deadline timer itself. So every write either is already tracked or is refused.
   - An external write in flight is never abandoned: shutdown waits until it resolves or hits its own request timeout (Google: 30 s).
   - A write still unresolved at the cap is recorded at once in `uncertain_external_writes`. The record is cleared if the write later resolves.
   - After the last write settles, shutdown yields so callers can record their outcomes, then checks again. That final check, the report and the exit run with no `await` in between.
5. **Shutdown files.** `shared/shutdown-state.json` shows the writes in flight while it runs. `shared/shutdown-report.json` is written before exit 0; the deploy reads it.
   - The report lists: writes still in flight at exit; uncertain writes recorded; uncertain writes that could **not** be recorded; every record that failed to be written or cleared; and writes refused after admission closed.
   - It says `clean` only when the first three are empty and no record failed. The deploy accepts nothing else.

The supervisor and the deploy only ever send `SIGTERM`.

## Supervisor

`scripts/phone/supervise.sh` runs in tmux session `aadi`. It runs
`node ~/aadi/current/dist/index.js` and starts it again when it exits.

- **One instance.** It holds `supervisor/supervisor.lock`; a second supervisor exits at once.
- **One app.** Before each start it checks that the recorded PID is gone. It never starts a second Aadi, or one while the old one is still shutting down.
- **Hold.** While `supervisor/hold` exists it starts nothing.
- **Intentional restarts.** A deploy writes `supervisor/intent` with the PID it stops, under the deploy lock. That exit is intentional and never counts as a crash.
- **Crash limit.** After `CRASH_LIMIT` crashes within `CRASH_WINDOW_S` it writes `supervisor/stopped` with the reason and exits.

Start it by hand: `tmux new-session -d -s aadi "sh ~/aadi/current/scripts/phone/supervise.sh"`.
After the migration, the boot script (`scripts/phone-boot.sh`) and `npm run phone:resume`
start it. `npm run phone:pause` closes the tmux session, and Aadi shuts down gracefully
on the hangup.

## Migration (one time, Stage 2: do not run before then)

`scripts/phone/migrate-to-releases.sh` moves the phone from `~/aadi-agent` (the old
`while true; npm start` loop) to this layout. Until the cutover, the running Aadi is
unaffected.

1. On the Mac, push a commit on `origin/main`: `npm run deploy -- --push-only <sha>`. This creates `~/aadi/repo.git` and pushes the commit.
2. Install the release-aware boot script: `npm run phone:install-boot`. It still starts the old loop until `~/aadi/current` exists.
3. On the phone, extract the scripts and prepare:
   ```sh
   mkdir -p ~/aadi/deploy-tools/<sha> && git --git-dir ~/aadi/repo.git archive <sha> scripts/phone | tar -x -C ~/aadi/deploy-tools/<sha>
   sh ~/aadi/deploy-tools/<sha>/scripts/phone/migrate-to-releases.sh prepare <sha>
   ```
   This creates the layout, copies the non-database runtime files with checksum verification (keeping the originals), and builds `releases/<sha>`.
4. Cutover, which stops the old Aadi only on evidence:
   ```sh
   sh ~/aadi/deploy-tools/<sha>/scripts/phone/migrate-to-releases.sh cutover <sha>
   ```
   1. It finds the old Aadi's processes by their folder under tmux session `aadi`.
      - It refuses, touching nothing, if a process from `~/aadi-agent` runs outside that session, or the session runs something else.
   2. **If the old Aadi is running**, its own heartbeat must name its running PID and say that it drains external writes and writes `shutdown-report.json` at shutdown (`shutdownReport: true`).
      - Code from before this PR, including 7bc7704 now on the phone, cannot: on SIGTERM it stops polling but never exits, and it keeps no record of a Gmail or Calendar write in flight. The cutover then refuses before touching anything: no signal is sent and the old Aadi keeps running.
      - Otherwise it pauses the restart loop (`SIGSTOP`, so nothing restarts the old Aadi) and records the stop in `shared/supervisor/old-aadi-stop`. It then sends `SIGTERM` to that PID only, and waits until the process exits on its own.
      - It requires that process's clean shutdown report, then waits for the rest of the old process tree to exit.
      - Time only bounds the wait (`SHUTDOWN_TIMEOUT_S + EXIT_GRACE_S`); past it the cutover refuses. Elapsed time is never proof, and nothing is ever killed.
   3. **If the old Aadi is not running**, it pauses the loop. If an earlier cutover asked a process to stop, it requires that process's clean report.
   4. Every unresolved write in the old database blocks, as in a deploy.
   5. Only then does it end the paused loop and close the old tmux session. On any refusal it says exactly what it touched and how to put it back: `kill -CONT <loop pid>` resumes the old loop unchanged. Nothing is moved.
   6. It copies every mutable runtime file again: `.env*`, Google credential and token files, heartbeat, and the old deploy result files. The outbox and pending-operation state are database rows, so they move with the database.
   7. It moves `aadi.db` only through SQLite's backup API, then compares `integrity_check` and the row count of every table.
   8. On any checksum or row-count mismatch it refuses: nothing is started, and it prints the command that restarts the old Aadi unchanged.
   9. It starts the supervisor on the new layout and requires the same readiness and stability as a deploy: ready within `READY_TIMEOUT_S`, then the same PID up for `STABLE_WINDOW_S` (120 s). Only then is the state `stable` and `VERSION` written. If either fails, it holds the supervisor and reports. Nothing rolls back.

**Blocker today:** the phone runs 7bc7704, which cannot show that its writes are
finished, so the cutover refuses while it runs. Moving past it is the owner's decision.

`~/aadi-agent` is never deleted or modified, except for a `MOVED-TO-RELEASE-LAYOUT.txt`
note. Once the new Aadi has run, its database is newer than the old folder's.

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
| `google-token.json`, `google-token-work.json` | Aadi (token refresh), `google:auth` | Rewritten whenever Google refreshes a token. |
| `aadi.db` (+ `aadi.db-journal` while writing) | Aadi | All state, including the outbox: scheduled sends, sequence steps, command sends, pending cards, uncertain writes. No WAL, so no `-wal`/`-shm`. |
| `.aadi-heartbeat` | Aadi | JSON: time, running sha, PID, start time, completed `getUpdates`. |
| `shutdown-state.json`, `shutdown-report.json` | Aadi | Graceful-shutdown progress and result. |
| `.aadi-deploy-result.json` | old `/build` deploy | Read once at startup. Nothing writes it now. |
| `.aadi-merge.json`, `.aadi-pr.json` | old `phone-self-deploy.sh` | Obsolete. Copied by the migration only to keep them. |
| `backups/` | deploy | Pre-deploy database backups. |
| `logs/` | supervisor, deploy | `aadi.log`, `supervisor.log`, deploy logs. Not rotated yet. |
| `supervisor/` | supervisor, deploy | Lock, PIDs, `hold`, `intent`, `stopped`. |

**Read-only, from the release folder:** `prompts/system.md`, `prompts/agents/*.md`,
`docs/sales_facts.md` (added sales facts live in the database), `package.json`
(`aadiRelease`), `RELEASE_SHA` and `VERSION`.

**Outside both folders:** temporary voice, document, backup and speech files in the
system temp folder, deleted after use.
