---
title: The plain test run resets the shared test database on this PC unless its address is unset first
author: Chris
date: 2026-12-19
branch: t3/sigil-rooms-email-wake-bridge
cost: { minutes: 5, tokens: 308158 }
id: l-2ba3aaad
scope: repo
status: active
src: agent
touches:
  - package.json
---

## Decided
Before a full test run on this Windows PC, unset the test database address, or point it at a throwaway Postgres you started yourself. A user-level Windows variable sets it in every shell, so the plain test run also runs the live-database suites and resets the shared test database.

## Tried and ruled out
Assuming the database suites skip by default, and clearing the variable in one shell. Each new shell gets it again, so a later run in another shell dropped and rebuilt the shared test database.

## Watch out
- The live relay database was not touched. The guard refuses any database whose name does not end in `_test`.
- The database suites also make the run much longer. With the CPU at 100%, a full run did not finish in 90 minutes.

In the code:
- Variable: `SIGIL_TEST_DATABASE_URL`, user scope, pointing at `sigil_test` in the `sigil-pg-test` container on port 55433.
- Safe run: `env -u SIGIL_TEST_DATABASE_URL npm test`.
- Reset: `applyMigrations(url, { reset: true })`, guarded by `sigil/scripts/assert-disposable-test-db.mjs`.
