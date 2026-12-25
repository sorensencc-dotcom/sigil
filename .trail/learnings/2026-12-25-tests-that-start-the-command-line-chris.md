---
title: Tests that start the command line timed out because start-up and neighbouring tests were charged to their clock
author: Chris
date: 2026-12-25
branch: fix/flaky-full-suite-tests
cost: { minutes: 1, tokens: 2338 }
id: l-29f8a26e
scope: repo
status: active
src: agent
touches:
  - sigil/cli/relay-up-bind-fail-closed.test.mjs
  - sigil/cli/agent-run-floor-warden.test.mjs
  - sigil/cli/registry-refresh.relay.test.mjs
---

## Decided
Put a time limit only on the behaviour under test, never on program start-up. Under a full run a start takes several times longer than alone. Tests that share a file and run side by side must start programs asynchronously.

In the code: `sigil/cli/relay-up-bind-fail-closed.test.mjs` starts its 5 s exit limit when the bind failure is reported, not at spawn. `sigil/cli/agent-run-floor-warden.test.mjs` runs its CLI starts through async `execFile` inside `describe(..., { concurrency: 4 })`.

## Tried and ruled out
- A port collision and a relay hang as the cause of the bind failure. The logs show it was killed at 5 s with no output at all, and the relay exits about 15 ms after it reports the failure.
- Raising the limit again. The accept test already had 60 s and still ran 59.9 s in a green run, because synchronous starts in the tests beside it blocked the shared event loop. Run alone it took 6 s, inside its file 19 s.

## Watch out
- The old accept test could not fail: it checked a field its helper never returned, so refused URLs passed too. Break the input once to see a new test go red.
- To reproduce a slow machine without loading it, delay only the command's start-up with a preload that sleeps when the script is `sigil.mjs`, set through `NODE_OPTIONS=--import`.
- Other tests still count start-up against a fixed wait, for example the 10 s wait in `sigil/cli/registry-refresh.relay.test.mjs`.
