---
title: "NSSM services are the chosen supervisor on the live Windows host, and restarting the relay service bounces every agent"
author: Chris
date: 2026-12-30
branch: docs/nssm-canonical-supervisor
cost: { minutes: 6, tokens: 53996 }
id: l-2b240407
scope: repo
status: active
src: agent
touches:
  - docs/backup-runbook.md
  - docs/ops-room-runbook.md
  - docs/service-config.md
  - scripts/windows/README.md
---

## Decided
On 2026-12-30 Chris chose NSSM services as the canonical supervisor on the live host. The same-named scheduled tasks are deprecated there, even though the generic service docs describe Task Scheduler as the Windows supervisor: the NSSM copy is what runs the live stack.

## Tried and ruled out
Disabling the tasks or killing their processes from a normal shell: both are denied, so an elevated shell is needed. A plain restart of the relay service is also not enough, because rooms-web and the agents depend on it.

## Watch out
Restarting the relay stops its five dependent services, so plan for all agents to bounce and start them again explicitly.

In the code: services `SigilStack_*`; `Stop-Service SigilStack_relay -Force`, then `Get-Service SigilStack_* | Start-Service`; `scripts/windows/README.md`.
