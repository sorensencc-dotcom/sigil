---
title: "The local live database test can hang on Windows before any test runs, so start the database yourself"
author: Chris
date: 2026-12-24
branch: feat/276-attachment-rendering
cost: { minutes: 6, tokens: 3384 }
id: l-dc3f529f
scope: repo
status: active
src: agent
touches:
  - sigil/scripts/live-db-local.mjs
  - sigil/scripts/live-db-tests.mjs
---

## Decided
Start a throwaway cluster by hand with pg_ctl, output redirected to files, create sigil_test, then run the live suite script with SIGIL_TEST_DATABASE_URL set. Stop the cluster afterwards.

## Tried and ruled out
npm run test:live:local ran for 30 minutes and printed only the npm header. The server had started, but the script never reached its "Disposable PostgreSQL" line. Likely cause, not proven: the started server keeps pg_ctl's output pipes open, so the script waits for ever.

## Watch out
Killing that hung run leaves a sigil-live-pg-* folder in the temp directory.

In the code: sigil/scripts/live-db-local.mjs, sigil/scripts/live-db-tests.mjs
