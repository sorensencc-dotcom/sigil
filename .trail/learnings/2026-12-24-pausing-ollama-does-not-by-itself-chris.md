---
title: Pausing Ollama does not by itself get the pre-push test run through on this PC
author: Chris
date: 2026-12-24
branch: fix/434-google-invitee-signin
cost: { minutes: 4, tokens: 15728 }
id: l-3fb67280
scope: repo
status: active
src: agent
touches:
  - sigil/bridges/v1/cli-registry.test.mjs
---

## Decided
No fix yet. When the pre-push full test run fails on one child-process time limit, do not assume the local model server is the whole cause.

## Tried and ruled out
- Running the push with Ollama paused for its whole duration: no model process appeared in any sample, and one command-start test still ran past its 10 second limit.
- Treating the failure as a fault in the change under test: a different test timed out on each of three runs.
- Ending only the model server process: it was started again within minutes.

## Watch out
What else loads the machine during the run was not measured.

In the code:
- `C:\dev\toolforge\scripts\with-ollama-paused.ps1` pauses Ollama around a command; it restarts `ollama serve` afterwards, not the tray app.
- `sigil/bridges/v1/cli-registry.test.mjs` uses a 10000 ms `spawnSync` limit.
