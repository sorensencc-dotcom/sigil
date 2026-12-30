---
title: "A dropped database connection must not cost the night's backup"
author: Chris
date: 2026-12-30
branch: chore/backup-failure-investigation
cost: { minutes: 11, tokens: 201630 }
id: l-03360a8f
scope: repo
status: active
src: agent
touches:
  - sigil/cli/backup-command.test.mjs
  - sigil/cli/backup-command.mjs
  - docs/backup-runbook.md
---

## Decided
The nightly backup retries when the database connection drops. The Dec 29 03:00 run failed once because Postgres stopped answering for minutes; the relay was logging 10 second timeouts before the backup started, and Postgres itself did not restart.
## Watch out
Why the database stalls is still unknown. Postgres logged nothing, so the Docker port forwarder or VM is the suspect, not proven. Task Scheduler history is disabled on this PC.
In the code: RETRY_DELAYS_MS in sigil/cli/backup-command.mjs; hop "relay.db_slow" in .sigil/logs/relay.out.log.
