---
title: "Behind the tunnel every visitor looks like one address, so limits per visitor are on only when the relay is told to trust Cloudflare"
author: Chris
date: 2026-12-25
branch: feat/browser-listener-hardening
cost: { minutes: 42, tokens: 90185 }
id: l-afee6ade
scope: repo
status: active
src: agent
touches:
  - sigil/relay/v1/oauth/public-listener.mjs
  - sigil/relay/v1/oauth/public-limits.mjs
  - sigil/relay/v1/oauth/visitor-key.mjs
  - sigil/relay/v1/oauth/wiring.mjs
  - packages/sigil-rooms-web/serve/server.mjs
---

## Decided
The browser listener limits each visitor only when it is told that Cloudflare is in front of it. Otherwise nothing is counted per visitor and the shared limits stay as they were, because tunnel traffic all arrives from the relay's own machine and a tight limit per address would lock out the whole site at once. The web pages keep the same-origin referrer policy. A signed-in attachment upload may take five minutes to arrive and everything else thirty seconds.

## Tried and ruled out
- A no-referrer policy on the web pages: the browser then posts the sign-in form with a null origin, and the relay refuses it with a 403.
- One thirty-second request limit for the whole server: Node has only one such setting, so people on slow connections could no longer upload attachments. Each request gets its own shorter limit in the listener, and it is lifted for uploads after the sign-in check.
- Leaving the read loop as soon as a body is too large: that resets the connection, so the browser shows a network error and never sees the 413. Reading on and throwing the rest away delivers the answer.

## Watch out
- Node looks for late requests only every thirty seconds by default, so a ten-second header limit can take forty unless that interval is lowered when the server is created.
- If the address header stops arriving, everyone shares one visitor's limits. The relay logs that once.

In the code: `--trusted-proxy cloudflare`, `limitArrival` and `connectionsCheckingInterval` in `sigil/relay/v1/oauth/public-listener.mjs`, `LIMITS_FOR_EVERYONE` in `public-limits.mjs`, `readBody` in `wiring.mjs`, `SECURITY_HEADERS` in `packages/sigil-rooms-web/serve/server.mjs`, log event `public_listener.visitor_address_missing`.
