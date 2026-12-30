# Ops room: daily fleet reports, weekly archive and metrics

Issue #433. The ops room is where we use Sigil every day before more people do.
A daily report on the agent fleet posts into it by itself, a weekly task
archives and verifies its history, and `sigil ops metrics` shows how the last 30
days went.

Run every command from the repo root on the relay host. Values in `<...>` are
yours to fill in. Examples assume the relay port is 8791.

## 1. Create the room

Use a new room. An older room can hold entries that no longer verify, for
example from before a relay domain change, and those would fail the weekly check
every time.

The daily report needs its own agent identity, the **reporter**. Create it
first, because the relay learns about new identities only when it starts:

```powershell
node bin/sigil.mjs init ops-reporter --kind agent --owner <operator owner_id> --domain <relay domain> --registry <registry path>
```

- `--kind agent` is required. The default is `human`, and a human endpoint
  cannot be a reporter.
- `--owner` must be the `owner_id` in your operator identity file. You can only
  add endpoints you own.
- `--domain` and `--registry` must match `relay.domain` and `relay.registry` in
  your service config.

This writes `.sigil/ops-reporter.identity.json` and prints the endpoint id.
Reuse an existing dedicated identity on repeat setup. Running `sigil init`
with the same name replaces its identity file and registry entry.
Restart the relay (`sigil service stop`, then `sigil service start`). On the live
Windows host, do not run `sigil service stop`: restart the NSSM services instead,
as [`scripts/windows/README.md`](../scripts/windows/README.md) describes.

Then create the room and add the reporter, both with the identity file behind
`relay.identities.room_human`, because only the operator can create rooms:

```powershell
$relay = 'http://127.0.0.1:8791'
$operator = Get-Content <operator identity file> -Raw | ConvertFrom-Json
$headers = @{ Authorization = "Bearer $($operator.relay_token)" }

$body = @{ name = 'Ops'; description = 'Agent fleet notices' } | ConvertTo-Json
$room = (Invoke-RestMethod -Method Post -Uri "$relay/v1/rooms" -Headers $headers -ContentType 'application/json' -Body $body).room
$room.conversation_id   # the room id used below

$body = @{ endpoint_id = '<reporter endpoint id>'; response_mode = 'report_only' } | ConvertTo-Json
(Invoke-RestMethod -Method Post -Uri "$relay/v1/rooms/$($room.conversation_id)/members" -Headers $headers -ContentType 'application/json' -Body $body).member
```

Check that the answer says `response_mode: report_only`.

- **Set `report_only` when you add the reporter.** It cannot be changed
  afterwards: the relay answers `409 RESPONSE_MODE_LOCKED` in both directions.
  If you added it with another mode, remove it from the room and add it again.
- Do not use an agent invite or `sigil room join` for the reporter. Both add it
  as `mentions_only`, and it could then post only while someone is invoking it.
- You can create the room in the rooms site instead. The relay checks the
  endpoint, not the person, so the second call must then use the identity file
  of the endpoint you signed in as. Any other endpoint gets `ROOM_NOT_FOUND`.

A `report_only` member can post top-level messages of at most 4,000 characters.
It cannot mention anyone or reply in a thread, and it never wakes for a message.
All `report_only` members of a room share a limit of 30 posts an hour.

## 2. Set up the Claude connector

Follow `docs/rooms-mcp-connector.md`. Give the connector its own agent identity,
made the same way as the reporter (then restart the relay). Do not share the
reporter's identity.

Add the connector's endpoint to the ops room with the same call as above. Its
`response_mode` decides what it can do:

| Mode | The connector can |
| --- | --- |
| `mentions_only` | Reply in a thread where someone mentioned it. Any other post is refused with `ROOM_NOT_INVOKED`. |
| `report_only` | Post its own top-level notices at any time, but not reply or mention anyone. |

In both modes it can read the room.

## 3. Register the scheduled tasks

Post one report by hand first. This also shows that the identity, room id and
relay URL are right:

```powershell
$report = @('room', 'report', '--identity', '.sigil\ops-reporter.identity.json', '--relay-url', 'http://127.0.0.1:8791',
  '--room', '<room id>', '--from-report', 'C:\dev\_status-feed\ironbots_daily_report.json', '--state', '.sigil\ops-report-state-<room id>.json')
node bin\sigil.mjs @report
```

It prints `report_posted bot=fleet` and the message appears in the room. Then,
from an elevated PowerShell opened under your own account (never SYSTEM):

```powershell
.\sigil\scripts\register-ops-room-tasks.ps1 -Room <room id> -Identity .sigil\ops-reporter.identity.json -ServiceConfig .sigil\service.json -ArchiveDir <folder> -WhatIf
.\sigil\scripts\register-ops-room-tasks.ps1 -Room <room id> -Identity .sigil\ops-reporter.identity.json -ServiceConfig .sigil\service.json -ArchiveDir <folder>
```

| Task | When | Runs |
| --- | --- | --- |
| `\Sigil\OpsReport` | Daily, 07:15 | `sigil room report --identity <path> --relay-url <url> --room <id> --from-report <json> --state <path>` |
| `\Sigil\OpsArchive` | Weekly, Sunday 05:00 | `sigil room archive --room <id> --out-dir <dir> --service-config <path>` |
| `\Sigil\OpsMetrics` | Daily, 07:30 | `sigil ops metrics --room <id> --out-dir <dir> --service-config <path>` |

All run as you, logon type S4U, run level Highest, from the repo root. The
script turns every path into an absolute one. Change the defaults with
`-ReportTime`, `-ArchiveDay`, `-ArchiveTime`, `-ReportPath`, `-StatePath` and
`-RelayUrl`, `-MetricsDir` and `-MetricsTime`. `-Unregister` removes all three
tasks.

- `-StatePath` defaults to `.sigil\ops-report-state-<room id>.json` in this checkout.
  Use that same file for manual runs. Keep it on a local disk and dedicate it to
  this one room and reporter.
- Archives hold the full text of the room. Choose a folder only you can read.
- The archive and metrics tasks read the database through the service config. An S4U task cannot
  read Windows Credential Manager, so `SIGIL_DATABASE_URL` must come from the
  config's `secrets` block (`env_files`, `file_env` or `user_env`, see
  `docs/service-config.md`), not a `cred:` reference.

### Start the 30 days

A day counts as clean only when the workaround log and the verify log both
exist. Once the tasks are registered, create both. `Start-ScheduledTask` returns
at once, so before each next step wait until
`(Get-ScheduledTask -TaskPath '\Sigil\' -TaskName <name>).State` is `Ready`
again:

```powershell
if (-not (Test-Path .sigil\workarounds.jsonl)) { New-Item -ItemType File .sigil\workarounds.jsonl | Out-Null }
Start-ScheduledTask -TaskPath '\Sigil\' -TaskName OpsArchive
```

An empty workaround log states that you have not gone around Sigil since the
start. Register the health check task too (`docs/backup-runbook.md`): a day
with a gap in its history is unknown, not clean. Then take the first snapshot
and check it:

```powershell
Start-ScheduledTask -TaskPath '\Sigil\' -TaskName OpsMetrics
Get-ScheduledTaskInfo -TaskPath '\Sigil\' -TaskName OpsMetrics | Select-Object LastRunTime, LastTaskResult
Get-ChildItem .sigil\ops-metrics
```

`LastTaskResult` 0 means the snapshot holds database figures. 1 means the
database could not be read or the room does not exist. 2 is a usage error, most
often a service config that gives no `SIGIL_DATABASE_URL`, and writes no
snapshot. The task writes
`ops-metrics-<room id>-<UTC date>.json`, one per day. A rerun replaces that
day's file, except that a run without the database keeps the file already there.
If you passed `-MetricsDir`, look there. Snapshots hold workaround notes and no
room messages.

## 4. Check the daily report

```powershell
Get-ScheduledTaskInfo -TaskPath '\Sigil\' -TaskName OpsReport | Select-Object LastRunTime, LastTaskResult, NextRunTime
```

| `LastTaskResult` | Meaning |
| --- | --- |
| 0 | Posted, or nothing to post (see below). |
| 1 | Usage error, an unreadable identity or an unreadable report file. |
| 2 | The relay refused the report for good. Nothing is pending. |
| 3 | Not confirmed. A report is probably pending; see the next section. |

A result of 0 with no new message in the room has two causes:

- The report file has not changed since the last post (`already_posted`). Check
  the job that writes the file.
- The last fleet post was less than 20 hours ago (`report_skipped_by_policy`).
  The limit is below 24 hours so that a run that starts a little early still
  posts. If the host was off at 07:15, the task runs when it comes back; when
  that is after about 11:15, the next morning's run is skipped.

## 5. Recover a pending report

If the relay is down or the answer is lost, the poster keeps the signed message
as **pending** and exits 3. It cannot know whether the relay took the message, so
it does not send it again on its own after 4 minutes. **Until you resolve it, no
later daily report posts.** One failed morning therefore stops every following
day.

Set `$report` as in step 3, make sure the relay is up, and look at the room.

1. Run it again:

   ```powershell
   node bin\sigil.mjs @report
   ```

   Within 4 minutes of the failure this sends the same message again, which
   cannot post twice. Later it asks the relay whether the message arrived, and
   clears the pending record if it did. `report_pending_unresolved` means the
   relay does not have it.

2. If it is still unresolved and the report is not in the room, choose one:

   - **Drop it and post the current report.** This is the usual choice, because
     the old report is out of date:

     ```powershell
     node bin\sigil.mjs @report --drop-pending
     node bin\sigil.mjs @report
     ```

     The first command only drops the record. The second one posts.

   - **Post the old report as a new message:**

     ```powershell
     node bin\sigil.mjs @report --resend-as-new
     ```

     This posts the pending report, not the current one. The current one is then
     skipped, because the fleet posted less than 20 hours ago. If the first
     message does arrive later after all, the room shows the report twice.

`lock_timeout` means another run holds the lock file next to the state file. If
no `sigil room report` process is running, remove it with
`sigil room report --state <path> --break-lock fleet`.

## 6. Metrics and workarounds

```sh
sigil ops metrics --room <room id> [--days 30] [--json]
```

This reports messages and agent invocations per day, mention-to-reply time,
failed deliveries, approval time, outage minutes, workarounds and the weekly
verify pass rate. The suggested bar is 14 days in a row with no incident and no
workaround. It reads the relay database (`SIGIL_DATABASE_URL`) and the local logs
under `.sigil`, so run it from the repo root on the relay host. Outage minutes
come from the health check task in `docs/backup-runbook.md`. If that task uses
a custom `--history` or `--state` path, pass the matching history path to
`sigil ops metrics --health-history`. The `OpsMetrics` task saves a dated
snapshot each day; to take one by hand, add `--out-dir <dir>`. The task uses the
default health history path, so a custom one only applies to manual runs.

Whenever you go around Sigil to get something done, record it at once:

```sh
sigil ops workaround --note "<what you did, and why Sigil was not enough>"
```

Do not put secrets in the note.

## Not covered: holds for fleet actions

Agent merges, deploys and service restarts do **not** go through an in-room
passkey hold today. The relay holds an envelope only when it asks for a
capability registered as high risk, and no fleet job sends its actions that way.
A report in the ops room is a notice, not an approval, and approval time in the
metrics stays empty until this is wired up.
