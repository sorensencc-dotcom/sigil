---
title: "Build the web client before the local live database tests, or the sign-in test hangs and fails"
author: Chris
date: 2026-12-25
branch: feat/browser-listener-hardening
cost: { minutes: 1, tokens: 0 }
id: l-ae225d44
scope: repo
status: active
src: agent
touches:
  - sigil/scripts/live-db-local.mjs
  - sigil/integration/oauth-login.e2e.test.mjs
---

## Decided
Run the web client's build first, then the local live database command. The sign-in test starts the real web server, which exits at once when there is no build. The test begins to watch for that exit too late, waits 45 seconds and fails, and the run then hangs on what it left open. With a build it passes in about 7 seconds.

## Tried and ruled out
- Blaming the slow machine or the closed idle connection from the earlier learning: a trace showed that the test had not sent one request when it failed.
- Starting the test database by hand to get around the Windows hang: not needed. The hang is proven to come from the output pipes the database keeps open. Starting only that one command without pipes let the normal command run to its end, so the lasting fix is a small change in the script.

## Watch out
With npm 11.17 the web test command stops at its install step when the user's npm settings contain an allow-scripts list, because the outer npm passes that list on in a form the inner install refuses. Its four steps work when they are run one by one, and skipping the build this way is what broke the sign-in test.

In the code: `waitFor` in `sigil/integration/oauth-login.e2e.test.mjs`; `defaultRun` in `sigil/scripts/live-db-local.mjs` should start `pg_ctl ... start` with `stdio: 'ignore'`; `npm run test:web` fails with `EALLOWSCRIPTS`.
