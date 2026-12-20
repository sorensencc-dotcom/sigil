---
title: The OAuth login end-to-end test fails with a connection reset on a slow PC
author: Chris
date: 2026-12-20
branch: t3/sigil-rooms-email-wake-bridge
cost: { minutes: 1, tokens: 2791 }
id: l-2a473b84
scope: repo
status: active
src: agent
touches:
  - sigil/integration/oauth-login.e2e.test.mjs
---

## Decided
Treat a connection reset in the one-origin login test as a race in the test on a slow machine, not as a login or relay bug. The guest-invite step runs the command line synchronously, which freezes the test process, and the proxy lives in that same process. If the command takes longer than Node's 5 second idle limit, the proxy closes the idle connection just as the client reuses it.

## Why
A forced 6 second pause after the invite command failed 2 of 2 runs with the reset. The same pause with connection reuse turned off in the client passed 2 of 2 runs.

## Tried and ruled out
- Blaming the missing web build: after building it, the reset still appeared in 2 of 3 plain runs.
- Raising the test timeout: it does not help, because the failure is the 5 second idle limit.

## Watch out
The test is not fixed yet. The small fix is a client that does not keep connections alive, in the request helper (makeClient).
