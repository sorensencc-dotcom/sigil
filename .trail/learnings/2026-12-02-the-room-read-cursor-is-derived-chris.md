---
title: "The room read cursor is derived from acknowledged deliveries, and the browser keeps its own watermark"
author: Chris
date: 2026-12-02
branch: feat/256-read-cursor
id: l-e3a6a89c
scope: repo
status: active
src: agent
touches:
  - packages/sigil-rooms-web/src/api/client.ts
  - packages/sigil-rooms-web/src/api/types.ts
  - packages/sigil-rooms-web/src/rooms/Timeline.spec.tsx
  - packages/sigil-rooms-web/src/rooms/Timeline.tsx
  - sigil/cli/memory-repository.mjs
  - sigil/relay/v1/postgres-repository.mjs
  - sigil/relay/v1/room-ack-route.test.mjs
  - sigil/relay/v1/room-ack.pg.test.mjs
  - sigil/relay/v1/room-routes.mjs
---

## Decided
The relay serves the caller's read cursor as GET on the room ack route, computed as the highest room_seq among that endpoint's acknowledged deliveries in the room (0 when none). No migration and no new table. The web client uses the higher of its local watermark and this cursor.

## Tried and ruled out
- A dedicated per-human cursor table written on every ack: exact and cross-endpoint, but a migration plus an extra write on a hot route. Revisit if devices turn out to sign in as separate endpoints.
- Replacing the local watermark outright (the issue's wording): the derived cursor skips the viewer's own messages and deliveries skipped for inbox depth, so the divider would land before the viewer's own rows.

## Watch out
- The derived cursor only ever under-reports, so a row it covers was read. It is per endpoint: two devices on different endpoints do not share it.
- The timeline waits for the cursor (3s cap) before choosing where to open, so a slow relay delays the first scroll position, not the rows.

In the code: sigil/relay/v1/postgres-repository.mjs (getRoomReadCursor), sigil/relay/v1/room-routes.mjs (GET ack), packages/sigil-rooms-web/src/rooms/Timeline.tsx (savedWatermark).
