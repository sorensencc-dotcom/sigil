---
title: "Check a merged pull request holds your last commit, and never read push success through a pipe"
author: Chris
date: 2026-12-20
branch: docs/rooms-web-redesign-plan
cost: { minutes: 2, tokens: 2226 }
id: l-b2a26487
scope: repo
status: active
src: agent
touches:
  - sigil/scripts/prepush-preflight.mjs
  - sigil/scripts/prepush-is-docs-only.mjs
---

## Decided
After a pull request merges, compare its head commit with the local branch tip before calling the work done.

## Tried and ruled out
Piping the push into tail: the background task reported exit code 0 although the push was rejected by the low-memory guard. The pull request then merged without the two newest commits.

## Watch out
The hook skips tests only for docs-only pushes. Adding images or learnings runs the full gate, which needs 2 GB of free RAM.

In the code: `sigil/scripts/prepush-preflight.mjs` (RAM guard), `sigil/scripts/prepush-is-docs-only.mjs` (skip rule). Use `gh pr view <n> --json headRefOid` against `git log -1`; run `git push` without `| tail`.
