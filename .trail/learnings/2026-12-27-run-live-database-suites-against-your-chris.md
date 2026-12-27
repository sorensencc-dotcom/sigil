---
title: "Run live database suites against your own throwaway database on the shared test server, not the shared one"
author: Chris
date: 2026-12-27
branch: t3/sigil-access-identity-alone-auth-for
cost: { minutes: 1, tokens: 3948 }
id: l-8bf61c15
scope: repo
status: active
src: agent
touches:
  - STATUS.md
  - docs/reply-ingress-runbook.md
  - sigil/cli/relay-up-flags.test.mjs
  - sigil/cli/sigil.mjs
  - sigil/relay/v1/reply-ingress.pg.test.mjs
  - docs/room-bot-connector.md
  - docs/threat-model.md
  - sigil/relay/v1/access-identity.mjs
  - sigil/relay/v1/access-identity.test.mjs
  - sigil/relay/v1/boards.pg.test.mjs
---

## Decided
To run *.pg suites on this PC without resetting the shared test database other sessions use, create a separate database whose name ends in _test on the same Postgres server, point SIGIL_TEST_DATABASE_URL at it for that shell only, and drop it when done. The disposable-database guard accepts it, and migrations reset only that database.

## Tried and ruled out
- Pointing the suites at the shared sigil_test: each file runs applyMigrations with reset, which drops and rebuilds it under any other session using it.

## Watch out
- The pre-push gate runs npm test, which also picks up the user-level SIGIL_TEST_DATABASE_URL. Unset it inside the wrapped push command.
- The gate's RAM preflight needs 2 GB free and has no override. On a loaded machine the push stops before any test runs.

In the code:
- Server: sigil-pg-test container, 127.0.0.1:55433. Create with CREATE DATABASE <name>_test through pg, then DROP DATABASE when finished.
- Guard: sigil/scripts/assert-disposable-test-db.mjs. Preflight: sigil/scripts/prepush-preflight.mjs.
