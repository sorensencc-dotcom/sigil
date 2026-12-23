---
title: Suspending the local model server before a push no longer holds; stop what is feeding it instead
author: Chris
date: 2026-12-23
branch: feat/board-model-api
cost: { minutes: 84, tokens: 335351 }
id: l-b6fcfb29
scope: repo
status: active
src: agent
touches:
  - docs/boards.md
  - sigil/relay/v1/boards.mjs
  - sigil/relay/v1/boards.pg.test.mjs
  - CHANGELOG.md
  - docs/reply-ingress-runbook.md
  - docs/threat-model.md
  - sigil/cli/sigil.mjs
  - sigil/migrations/051_boards.sql
  - sigil/migrations/051_boards.test.mjs
  - sigil/relay/v1/board-store.mjs
---

## Decided
- No decision yet. The recommendation to the owner is to turn off whatever sends work to the local model server before a push, not to suspend the server.

## Tried and ruled out
- Suspending the model server process. Its CPU use fell to zero, but within minutes its parent program had replaced it with a new, equally busy one.
- Blaming the change under test. The same three command-start tests timed out on a clean checkout of main under the same load.

## Watch out
- The memory plugin's background worker was the only client connected to the model server. Hooks in other open Claude sessions start that worker again, so stopping it once does not last.
- Under this load the command line took 6 to 19 seconds to start, so tests with 10 and 30 second limits fail.
- In the code: `llama-server` is a child of `ollama serve`. Find its clients with `Get-NetTCPConnection -RemotePort 11434 -State Established`. The worker is `bun ... worker-service.cjs --daemon` from claude-mem. Tests that timed out: `sigil/cli/relay-up-bind-fail-closed.test.mjs`, `sigil/cli/registry-refresh.relay.test.mjs`.
