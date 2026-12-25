---
title: "Shut down the relay's live streams first, or it never finishes stopping"
author: Chris
date: 2026-12-25
branch: t3/sigil-slop-audit
cost: { minutes: 73, tokens: 696280 }
id: l-104c86c2
scope: repo
status: active
src: agent
touches:
  - sigil/relay/v1/http-guard.test.mjs
  - sigil/relay/v1/http-guard.mjs
  - sigil/relay/v1/http-server.approval-cap.test.mjs
  - sigil/cli/inbox-watch.test.mjs
  - probe-shutdown.tmp.mjs
  - sigil/relay/v1/stream-server.mjs
  - sigil/relay/v1/accept-envelope.mjs
  - sigil/relay/v1/http-server.mjs
---

## Decided
On shutdown the relay ends its own streams before closing its HTTP servers, sending a close frame and then dropping the connection, and marking them as closed by the relay so they are not counted as drops.

## Tried and ruled out
Relying on the HTTP server close alone: upgraded connections keep it waiting, so Ctrl+C hung while any client was attached.

## Watch out
A listener passed to the Node HTTP server must go through the shared request guard, or one malformed request line ends the process.

In the code: `close()` in `sigil/relay/v1/stream-server.mjs`, the shutdown in `cmdRelayUp`, `sigil/relay/v1/http-guard.mjs`.
