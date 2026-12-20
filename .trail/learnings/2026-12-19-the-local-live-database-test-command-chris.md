---
title: The local live-database test command hangs on Windows; start the throwaway Postgres detached instead
author: Chris
date: 2026-12-19
branch: t3/sigil-rooms-email-wake-bridge
cost: { minutes: 1, tokens: 1765 }
id: l-694c6a73
scope: repo
status: active
src: agent
touches:
  - sigil/scripts/live-db-local.mjs
---

## Decided
On Windows, run the live-database suites against a throwaway Postgres that was started detached, not through the local wrapper. The wrapper waits for the start command's output pipes to close. The database server inherits those pipes on Windows, so they stay open and the wrapper never reaches the tests.

## Tried and ruled out
- Running the wrapper with Postgres 16 binaries: the server came up, but no test started in over 8 minutes.
- Installing the package the wrapper's own hint names: on Windows the hint and the lookup folder say `win32-x64`, but the package is published as `windows-x64`.

## Watch out
Stopping the wrapper leaves its Postgres server running. Stop that server by its own data folder.

In the code:
- Cause: `defaultRun` in `sigil/scripts/live-db-local.mjs` resolves on the child's `close` event; `pg_ctl start` is run through it with piped stdio.
- Binaries: `npm i --no-save @embedded-postgres/windows-x64@16.16.0-beta.19`, then `SIGIL_PG_BIN=node_modules/@embedded-postgres/windows-x64/native/bin`.
- What worked: `initdb`, then `Start-Process pg_ctl ... start`, create `sigil_test`, set `SIGIL_TEST_DATABASE_URL`, and run `node sigil/scripts/live-db-tests.mjs` or one suite with `node --test`.
