---
title: "Deleting unit tests will not make Sigil's test run faster, and very few are safe to delete"
author: Chris
date: 2026-12-25
branch: t3/trim-redundant-tests
cost: { minutes: 34, tokens: 277565 }
id: l-21530815
scope: repo
status: active
src: agent
touches:
  - sigil/cli/registry-refresh.test.mjs
  - tests/trm-collaborative_delegation_and_lean_proofs.test.mjs
  - sigil/cli/agent-run-floor-warden.test.mjs
  - sigil/cli/phase7-setup-storage.win.test.mjs
  - sigil/cli/relay-up-browser.test.mjs
  - sigil/cli/send-with-receipt.exit-codes.test.mjs
  - sigil/ingress/v1/agentmail-polling-webhook-queue.test.mjs
  - tests/trm-ACT-20261221-sigil-linux-node24-ci-main.test.mjs
---

## Decided
A December 2026 pruning pass found only 5 of about 3600 tests safe to delete. Treat further pruning as maintenance work, not a speed fix: test files run in parallel, so wall time follows the slowest process-spawning files. To speed up the run, work on those files.

In the code: the slowest were `sigil/cli/agent-run-floor-warden.test.mjs`, `sigil/cli/phase7-setup-storage.win.test.mjs` and `sigil/cli/relay-up-browser.test.mjs`, 36 to 39 s each in a 57 s local run.

## Tried and ruled out
- Deleting tests from `tests/trm-*` that look like repeats of nearby suites: each CI policy test there caught at least one deliberate break alone.
- Deleting the allowed-bridges constant test: nothing else notices several bridge kinds being dropped.
- Limiting test concurrency for one push through an environment variable: Node rejects `--test-concurrency` in `NODE_OPTIONS`.

## Watch out
A receipt-wait test uses a real 30 ms timer and can fail the push gate on a loaded machine while passing alone.

In the code: `sigil/cli/send-with-receipt.exit-codes.test.mjs`, the harness `timeoutMs: 30`.
