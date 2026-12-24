---
title: "Pause the local model server before the push gate, or startup timeouts fail tests that are fine"
author: Chris
date: 2026-12-24
branch: feat/276-attachment-rendering
cost: { minutes: 11, tokens: 30554 }
id: l-a5eefbfd
scope: repo
status: active
src: agent
touches:
  - sigil/cli/relay-up-bind-fail-closed.test.mjs
---

## Decided
Run the push inside the toolforge pause wrapper (scripts/with-ollama-paused.ps1), and only when no other worktree is running tests. No --no-verify.

## Tried and ruled out
Killing llama-server alone: a new model load appeared about ten minutes later. Retrying under load: each attempt failed on different timeouts while the CLI took 7 to 37 seconds just to print help.

## Watch out
Two wrapper runs overlap badly: the second sees Ollama already stopped and will not restore it, and the first restores it when it ends, possibly mid-gate for the second.

In the code: .githooks/pre-push, sigil/cli/relay-up-bind-fail-closed.test.mjs (5s spawn limit)
