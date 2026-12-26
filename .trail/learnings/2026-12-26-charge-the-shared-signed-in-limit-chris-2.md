---
title: "Charge the shared signed-in limit only after the session checks out, and give made-up cookies their own limit"
author: Chris
date: 2026-12-26
branch: fix/487-listener-gaps
id: l-13d646d4
scope: repo
status: active
replaces: l-10c3e3e5
src: agent
touches:
  - docs/threat-model.md
  - sigil/relay/v1/oauth/public-limits.mjs
---

## Decided
The public listener counts each visitor before any database work, but charges the shared signed-in count only after the session lookup succeeds. Failed lookups have their own shared count. When that is used up, an address with a finished failure in the current minute gets no more lookups. Stream upgrades have a per-visitor limit and no shared one.
## Tried and ruled out
Moving the whole count after authentication lets made-up cookies drive unlimited database reads. Refusing all lookups once failures hit the cap only moves the lockout onto signed-in people. Refusing while a lookup is still running would reject a signed-in page's parallel requests during a flood. A shared limit on stream upgrades would give strangers a way to lock out reconnects.
## Watch out
A new address that sends made-up cookies in parallel can cost up to its full per-visitor limit of reads, not one; edge rate rules at the proxy are what bound that.
In the code: createRequestLimiter in sigil/relay/v1/oauth/public-limits.mjs.
