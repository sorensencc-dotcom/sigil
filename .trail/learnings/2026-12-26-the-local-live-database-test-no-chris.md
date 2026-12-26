---
title: "The local live database test no longer hangs on Windows, so do not set up a cluster by hand"
author: Chris
date: 2026-12-26
branch: fix/live-db-local-pg-ctl-hang
id: l-77309ebc
scope: repo
status: active
replaces: l-dc3f529f
src: agent
touches:
  - sigil/scripts/live-db-local.mjs
---

## Decided
Run npm run test:live:local on Windows without preparing a database first. The suspected cause is now proven: the database server kept the start command's output pipes open. The runner no longer pipes that output.

## Tried and ruled out
Hand-starting a cluster worked but was only a way around the runner. On the old code the runner stayed silent until the server was stopped.

## Watch out
Build the web client first, because the sign-in test starts the real web server and fails without a build. Force-killing a run can still leave a server and a temp data folder behind.

In the code: runCommand in sigil/scripts/live-db-local.mjs.
