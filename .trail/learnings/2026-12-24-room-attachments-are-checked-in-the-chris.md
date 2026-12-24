---
title: "Room attachments are checked in the browser and shown from a blob, and agents only get references"
author: Chris
date: 2026-12-24
branch: feat/276-attachment-rendering
cost: { minutes: 97, tokens: 245880 }
id: l-51381c7b
scope: repo
status: active
src: agent
touches:
  - packages/sigil-rooms-web/src/api/types.ts
  - packages/sigil-rooms-web/src/pages/MentionsView.tsx
  - packages/sigil-rooms-web/src/rooms/Attachments.spec.tsx
  - packages/sigil-rooms-web/src/styles.css
  - sigil/bridges/v1/floor-warden-bridge.test.mjs
  - packages/sigil-rooms-web/src/serve.spec.ts
  - CHANGELOG.md
  - packages/sigil-rooms-web/serve/server.mjs
  - packages/sigil-rooms-web/src/api/client.ts
  - packages/sigil-rooms-web/src/rooms/Attachments.tsx
---

## Decided
The web client checks size and SHA-256 against the signed reference before it makes any blob URL, so the server CSP has to allow blob: in img-src. Bridges pass agents the four signed fields, never bytes, and omit the key for text-only messages. The compact history view in the contracts folder still drops attachments, left for Chris because it is a public contract.

## Watch out
Any list nested inside a timeline row is centred by the timeline's own list rule. The jsdom tests do not see this; only a screenshot of the built app against a real relay did.
The live database script names a win32-x64 Postgres package that does not exist on npm. The one that installs is @embedded-postgres/windows-x64, then point SIGIL_PG_BIN at its native/bin.
Rooms web tests time out in different files when this machine is loaded; a quiet run passes.

In the code: packages/sigil-rooms-web/src/rooms/Attachments.tsx, packages/sigil-rooms-web/serve/server.mjs, packages/sigil-rooms-web/src/styles.css, sigil/bridges/v1/attachment-refs.mjs, sigil/scripts/live-db-local.mjs
