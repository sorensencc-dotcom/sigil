---
title: "A new delete action under rooms must also be allowed on the browser listener, or it works in tests and fails for signed-in users"
author: Chris
date: 2026-12-30
branch: fix/attachment-quota-abuse
cost: { minutes: 14, tokens: 280461 }
id: l-bb3753ff
scope: repo
status: active
src: agent
touches:
  - sigil/relay/v1/oauth/public-listener.mjs
  - sigil/relay/v1/room-attachments.mjs
  - sigil/migrations/045_room_attachments.sql
  - packages/sigil-rooms-web/src/rooms/Composer.tsx
  - packages/sigil-rooms-web/src/rooms/useSend.ts
  - sigil/relay/v1/room-routes.mjs
  - sigil/relay/v1/postgres-repository.mjs
  - sigil/cli/memory-repository.mjs
  - sigil/relay/v1/room-attachments-routes.test.mjs
  - sigil/relay/v1/room-attachments.pg.test.mjs
---

## Decided
Discarding an unsent upload is a DELETE under a room. The browser (cookie) listener has its own method and path allowlist and passes only GET and POST under rooms, so the route was added there explicitly and only for one attachment.

## Watch out
Bearer-token route tests and the browser tests in token mode do not go through that allowlist, so a missing entry answers 404 only on the live, signed-in console.

In the code: `matchPublicRoute` in sigil/relay/v1/oauth/public-listener.mjs.
