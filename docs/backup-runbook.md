# Backups, restore drill and health checks

Issue #435. The relay and its Postgres database run on one host. This runbook
makes losing that host survivable: a nightly encrypted backup kept off the
host, a monthly restore drill that proves the backup opens, and health checks
that alert when something stops.

## What is backed up, and what is not

`sigil backup create` backs up the relay's Postgres database with
`pg_dump --format=custom`: rooms, envelopes, deliveries, relay jobs, humans,
sessions, audit rows, and the relay-held signing keys of humans and bots in
their wrapped (encrypted) form.

These are **not** in the backup and must be kept somewhere else, such as a
password manager, because the backup is useless without them or because they
open it:

| Secret | Why it is kept apart |
| --- | --- |
| The backup key (`SIGIL_BACKUP_KEY`) | Opens every backup. |
| `SIGIL_ROOM_KEY_WRAP_KEY`, `SIGIL_ROOM_BOT_KEY_WRAP_KEY` | Open the wrapped human and bot signing keys inside the dump. `sigil backup create` refuses a backup key equal to either one. |
| Identity files under `.sigil/` (relay system, room human, federation, agents), `.sigil/registry.json` and `.sigil/service.json` | Endpoint private keys and the stack layout. They change rarely; copy them again after any `sigil init`, `bot add` or key rotation. |
| The secrets env files and OAuth client secrets | Can be reissued by their providers, but restoring is faster with a copy. |

Anyone with a backup and the backup key can read every room. Anyone with a
backup, the backup key and a wrap key can also sign as the humans or bots that
key covers. Keep the three apart.

## One-time setup

1. **Make a backup key** and store it in your password manager:

   ```sh
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```

2. **Choose where backups go.** Pick one target:
   - `s3`: an S3-compatible bucket such as Cloudflare R2. Recommended: it is
     off the host by itself, needs no sync client, and its lifecycle rule
     deletes old backups. Create a private bucket and an API token limited to
     that bucket (object read and write). Add a lifecycle rule that deletes
     objects older than 35 days, the retention in
     `docs/specs/sigil-policy-parameters-v1.0.md`.
   - `dir:<path>`: a folder that a sync client copies off the host (for
     example a Google Drive or OneDrive folder). The command keeps the newest
     14 backups (`--keep`). A plain local folder is not off the host.

3. **Put the settings in a secrets env file** that your service config already
   loads (`secrets.env_files` in `.sigil/service.json`), or a new file listed
   there. Every scheduled run loads it with `--service-config`:

   ```sh
   SIGIL_BACKUP_KEY=<the key from step 1>
   SIGIL_BACKUP_TARGET=s3
   SIGIL_BACKUP_S3_ENDPOINT=https://<account id>.r2.cloudflarestorage.com
   SIGIL_BACKUP_S3_BUCKET=<bucket>
   SIGIL_BACKUP_S3_ACCESS_KEY_ID=<token access key id>
   SIGIL_BACKUP_S3_SECRET_ACCESS_KEY=<token secret>
   # SIGIL_BACKUP_S3_REGION=auto        (default)
   # SIGIL_BACKUP_S3_PREFIX=sigil/      (default)
   # Postgres in Docker: run the tools inside the container, so their version matches the server
   SIGIL_BACKUP_DOCKER_CONTAINER=<postgres container name>
   # Drill scratch database on the same server; its name must end in _drill
   SIGIL_BACKUP_DRILL_DATABASE_URL=<your SIGIL_DATABASE_URL with the database name changed to sigil_drill>
   ```

   `SIGIL_DATABASE_URL` comes from the same secrets block the relay uses.
   A scheduled task that runs with logon type S4U cannot read Windows
   Credential Manager, so use an env file or `secrets.user_env` here, not a
   `cred:` reference.

4. **Run one backup by hand** from the repo root and check the target:

   ```sh
   node bin/sigil.mjs backup create --service-config .sigil/service.json
   node bin/sigil.mjs backup list --service-config .sigil/service.json
   ```

   Each backup is two objects: `sigil-backup-<UTC time>.sigilbk` (encrypted)
   and its `.manifest.json` (size, SHA-256, `pg_dump` version, and the encrypted
   result of the live room check).
   The manifest is written last, so a backup without one is an upload that did
   not finish. The last result is written to `.sigil/backup-status.json`.

5. **Run the first drill** (below) and keep its record.

6. **Schedule it.** On Windows, from an elevated PowerShell opened under your
   own account (never SYSTEM):

   ```powershell
   .\sigil\scripts\register-backup-tasks.ps1 -ServiceConfig .sigil\service.json -WhatIf
   .\sigil\scripts\register-backup-tasks.ps1 -ServiceConfig .sigil\service.json
   ```

   This registers `\Sigil\Backup` (daily, 03:00), `\Sigil\BackupDrill`
   (every 4 weeks, Sunday 04:00) and `\Sigil\HealthCheck` (every 5 minutes).
   All three run as you, logon type S4U, run level Highest, from the repo
   root. Change the times with `-BackupTime`, `-DrillDay`, `-DrillTime` and
   `-HealthEveryMinutes`. `-Unregister` removes them. On Linux or macOS, run
   the same three commands from cron or a systemd timer.

If the database connection drops during `backup create`, it tries again after
2 minutes and again after 10, then records the failure. When a later try
works, `.sigil/backup-status.json` keeps `retries` and `last_retry_error`
until the next backup, and `sigil health check` adds the count to its backup
line. A recovered drop does not alert, but it is worth a look, because the
cause of the 2026-12-29 drop is not known.

## Restore after losing the host

1. Install Node, Postgres (the same major version or newer) and the repo on
   the new host. Put back the identity files, `registry.json`, `service.json`,
   the secrets env files and the wrap keys from where you kept them.
2. Create an empty database for the relay.
3. Restore the newest backup into it. The command refuses a database that
   already has tables:

   ```sh
   node bin/sigil.mjs backup restore --service-config .sigil/service.json \
     --database-url <connection string of the new, empty database>
   ```

   Use `--name <file>` for an older backup, or `--file <path>` for a file you
   downloaded yourself (its `.manifest.json` beside it is checked when present).
4. Run `npm run db:migrate` (a no-op when the code and backup match), start the
   stack with `sigil service start` (on the live Windows host, start the NSSM
   `SigilStack_*` services instead), and export one room to check it:
   `sigil room export --room <id> --out room.json` then `sigil verify room.json`.
5. Ask room members to sign in again if their sessions expired while the host
   was down.

## Restore drill

`sigil backup drill` proves a backup opens. It fetches the newest backup from
the target, checks it against its manifest, drops and recreates the scratch
database (only a name ending in `_drill`), restores into it, exports every room
and verifies each transcript offline (the same checks as `sigil verify`), then
drops the scratch database (`--keep-db` keeps it).

`sigil backup create` runs the same room check on the live database, in the
same snapshot it dumps, and stores the result with the backup. The drill passes
only when the restored rooms match it: the same rooms, entries, keys and
verification problems. A problem the live database already had is reported as a
known problem and does not fail the drill, because the backup did not cause it.
It still needs a look: `backup create` prints the count, so a count that grows
means live history changed. If the live check could not run, `backup create`
says so and still takes the backup. The drill of such a backup, or of one made
before this check existed, fails on any verification problem.

One JSON line per drill is
appended to `.sigil/backup-drills.jsonl` (`--record`): time, backup name, table
and migration counts, rooms, entries, whether it was compared with the live
database, known problems, rooms that failed, and `ok`. Exit 1 means
the drill failed.

```sh
node bin/sigil.mjs backup drill --service-config .sigil/service.json
```

The scheduled task runs it every 4 weeks. After a manual drill, note the
result in the issue or retro, for example:
`2026-12-20 drill: ok, sigil-backup-20261220T080000Z, 48 migrations, 6 rooms, 1,204 entries verified`.

## Health checks and alerts

`sigil health check` runs on the host every 5 minutes. It checks:

| Check | Fails when |
| --- | --- |
| Relay health | `GET /v1/health` on the relay port is not `200` with `status: ok` (this also covers the database probe). |
| Public URL n | A URL passed with `--public-url` (or `SIGIL_HEALTH_PUBLIC_URLS`, comma-separated) answers 5xx or not at all. Point it at the rooms site to catch a stopped tunnel. |
| Dead-letter deliveries / relay jobs | Any delivery or relay job reached `dead_letter` since the last run. |
| Relay job backlog | More than 50 open `relay_jobs`, or the oldest is over 15 minutes old. |
| Agent stream disconnects | More than 10 agent streams dropped since the last run (`--max-stream-disconnects`). Skipped when the relay is older than this check. |
| Backups | The last good backup is over 36 hours old, or the latest run failed. Skipped until the first backup writes `.sigil/backup-status.json`. |

Alerts go to `SIGIL_ALERT_WEBHOOK_URL` when a check starts failing, every 60
minutes while it keeps failing (`--realert-minutes`), and once when it
recovers. The body is plain text, which suits ntfy-style push services; set
`SIGIL_ALERT_FORMAT=slack` or `discord` for those webhooks. An alert that cannot
be delivered is retried on the next run.

A check on the host cannot report that the host itself is off. For that,
`SIGIL_HEARTBEAT_URL` is pinged after every run where all checks pass. Point it
at a dead-man's-switch service (for example healthchecks.io) with a 5-minute
period and a 10-minute grace: it alerts you when the pings stop, which covers a
powered-off host, a lost network, a stopped scheduler or failing checks.

Both URLs are secrets (anyone with them can send you alerts or silence the
heartbeat). Keep them in the secrets env file; the command never prints them.

### Agent stream disconnects

The relay counts streams that drop without a clean close: a crashed or killed
process, a lost connection, or a client that gave up on missed heartbeats. It
does not count clean exits, refused sign-ins or streams the relay closed itself.
`GET /v1/health` reports the totals since the relay started under `streams`, only
when the request's `Host` is loopback. Each drop also writes a `stream.dropped`
line with the endpoint id to the relay log, which is where to look first when
this alert fires.

The check compares agent drops with the last run. Browser drops are counted but
never alert, because a sleeping laptop causes them. One agent that dies and stays
down is a single drop, so this check does not catch it.
