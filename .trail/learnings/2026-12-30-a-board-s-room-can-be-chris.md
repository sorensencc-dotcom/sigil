---
title: "A board's room can be changed after it is created, by the owner signed in through the browser"
author: Chris
date: 2026-12-30
branch: feat/510-board-management-ui
cost: { minutes: 29, tokens: 346676 }
id: l-35f016dc
scope: repo
status: active
replaces: l-a0f3fd08
src: agent
touches:
  - CHANGELOG.md
  - docs/qa/board-management/desktop-2-create.png
  - docs/qa/board-management/desktop-4-settings.png
  - docs/qa/board-management/desktop-7-delete-error.png
  - docs/qa/board-management/phone-1-board.png
  - docs/qa/board-management/phone-2-create.png
  - docs/qa/board-management/phone-3-create-error.png
  - docs/qa/board-management/phone-4-settings.png
  - docs/qa/board-management/phone-6-confirm-delete.png
  - packages/sigil-rooms-web/src/boards/BoardConfirm.tsx
---

## Decided
A board can be attached to a room, moved or detached after creation, both through the API and in the web app, because choosing only at creation forced a delete and recreate of a live board.

## Tried and ruled out
Assuming the gap still needed a new relay route when the web work started: it did not, because the route had already shipped and only the screen was rough.

## Watch out
The room check uses only the endpoint of the current sign-in, so a room joined under another of the owner's sign-ins is neither listed nor attachable. Email notify needs no room; only agents reached through a room do.

In the code: `board.update` in `sigil/relay/v1/boards.mjs`; `packages/sigil-rooms-web/src/boards/RoomSelect.tsx`.
