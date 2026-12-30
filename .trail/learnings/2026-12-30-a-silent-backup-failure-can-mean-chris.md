---
title: A silent backup failure can mean the alert and drill tasks are gone
author: Chris
date: 2026-12-30
branch: chore/backup-failure-investigation
cost: { minutes: 1, tokens: 5520 }
id: l-be7d6e27
scope: repo
status: active
src: agent
touches:
  - sigil/cli/backup-command.test.mjs
  - sigil/cli/backup-command.mjs
  - sigil/scripts/register-backup-tasks.ps1
---

## Decided
When backup alerts are silent, first check that the scheduled health check and restore drill tasks still exist. On Dec 29 only the backup task was registered; health history stopped on Dec 25 at about 17:25 local, so the Dec 27 drill never ran and the failed backup alerted nobody.
## Watch out
Who removed the two tasks is unknown, and Task Scheduler history is disabled on this PC. Re-registering needs an elevated shell, which is the owner's step.
In the code: sigil/scripts/register-backup-tasks.ps1 with -ServiceConfig .sigil\backup.json; .sigil/health-history.jsonl; schtasks /query /tn \Sigil\HealthCheck.
