---
title: "The local live database command runs on Windows again, so no hand-started server is needed"
author: Chris
date: 2026-12-26
branch: fix/live-db-local-pg-ctl-hang
id: l-8d3e3e0d
scope: repo
status: active
replaces: l-694c6a73
src: agent
touches:
  - CHANGELOG.md
  - sigil/scripts/live-db-local.mjs
  - sigil/scripts/live-db-local.test.mjs
---

## Decided
Use npm run test:live:local on Windows as on any machine. The hang was in the runner: it captured the output of the start command through pipes, and the database server inherited them, so they never closed. The runner now discards that output; the server still logs to its own file.

## Tried and ruled out
Reproduced on the old code: the start command had exited and the server accepted connections, but nothing printed until the server was stopped. Waiting for the process to exit while keeping the pipes would leave the pipes open.

## Watch out
Any new step in that runner that starts a long-lived process must not pipe its output. Killing a run by force can still leave a server and a temp data folder behind.

In the code: runCommand in sigil/scripts/live-db-local.mjs. Replaces the hand-started-cluster workaround. Windows binaries package is @embedded-postgres/windows-x64.
