---
title: "A dropped database connection must not cost the night's backup"
author: Chris
date: 2026-12-30
branch: chore/backup-failure-investigation
cost: { minutes: 5, tokens: 14326 }
id: l-c878cefd
scope: repo
status: active
replaces: l-03360a8f
src: agent
touches:
  - sigil/cli/backup-command.test.mjs
  - sigil/cli/backup-command.mjs
---

## Decided
The nightly backup retries when the database connection drops. The Dec 29 03:00 run failed once because Postgres stopped answering for about 70 seconds; the relay logged 10 second timeouts that began just before the backup started, and Postgres itself did not restart.
## Watch out
Why the database stalls is still unknown. Postgres logged nothing. The failed address was IPv6 localhost, held by the WSL port relay, and the relay also connects through localhost, so that relay is a suspect, not proven. Task Scheduler history is disabled on this PC.
In the code: RETRY_DELAYS_MS in sigil/cli/backup-command.mjs; hop "relay.db_slow" in .sigil/logs/relay.out.log.
