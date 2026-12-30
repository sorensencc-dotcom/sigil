---
title: "A green required check does not mean the web app works, so read the web client check and drive new relay calls against a real local relay"
author: Chris
date: 2026-12-30
branch: fix/528-attachment-send
cost: { minutes: 23, tokens: 125974 }
id: l-35bb0d03
scope: repo
status: active
src: agent
touches:
  - packages/sigil-rooms-web/e2e/rooms.e2e.ts
  - packages/sigil-rooms-web/src/api/client.spec.ts
  - packages/sigil-rooms-web/src/api/client.ts
  - packages/sigil-rooms-web/src/rooms/Composer.spec.tsx
  - packages/sigil-rooms-web/src/rooms/Composer.tsx
  - packages/sigil-rooms-web/src/styles.css
  - sigil/relay/v1/room-attachments.mjs
---

## Decided
Treat the web client check as blocking before merging any web change, even though it is not one of the required checks. A new web call to the relay gets a browser test against a real local relay, not only a mocked client.

## Tried and ruled out
Trusting unit tests with a mocked upload: they returned a bare attachment reference, while the relay's real answer carries an extra status field, so every message with an attachment was rejected although all unit tests passed. The change was merged with the web client check red.

## Watch out
The browser tests start a relay that inherits the shell's environment, so clear database variables first. They serve the built bundle, so a failed build silently leaves the previous bundle under test.

In the code: `packages/sigil-rooms-web/e2e/rooms.e2e.ts`, `uploadAttachment` in `packages/sigil-rooms-web/src/api/client.ts`; `npm run test:e2e` in `packages/sigil-rooms-web`.
