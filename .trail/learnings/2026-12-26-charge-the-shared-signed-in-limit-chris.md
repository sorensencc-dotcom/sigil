---
title: "Charge the shared signed-in limit only after the session checks out, and give made-up cookies their own limit"
author: Chris
date: 2026-12-26
branch: fix/487-listener-gaps
id: l-10c3e3e5
scope: repo
status: active
src: agent
touches:
  - CHANGELOG.md
  - STATUS.md
  - docs/service-config.md
  - docs/threat-model.md
  - sigil/cli/service-config.mjs
  - sigil/cli/service-config.test.mjs
  - sigil/cli/sigil.mjs
  - sigil/relay/v1/http-server.mjs
  - sigil/relay/v1/http-server.test.mjs
  - sigil/relay/v1/oauth/public-limits.mjs
---

## Decided
The public listener counts each visitor before any database work, but charges the shared signed-in count only after the session lookup succeeds. Failed lookups have their own shared count. When that is used up, only an address with no failure in the current minute gets a lookup. Stream upgrades have a per-visitor limit and no shared one.
## Tried and ruled out
Moving the whole count after authentication lets made-up cookies drive unlimited database reads. Refusing all lookups once failures hit the cap only moves the lockout onto signed-in people. A shared limit on stream upgrades would give strangers a way to lock out reconnects, and a bad upgrade costs no database work.
## Watch out
Each new address can still cost one database read; edge rate rules at the proxy are what bound that.
In the code: createRequestLimiter in sigil/relay/v1/oauth/public-limits.mjs.
