---
title: "Choose a board's room when creating it, because no API can attach one later"
author: Chris
date: 2026-12-26
branch: main
cost: { minutes: 4, tokens: 176016 }
id: l-a0f3fd08
scope: repo
status: active
src: agent
touches:
  - STATUS.md
  - sigil/relay/v1/boards.mjs
  - docs/boards.md
  - sigil/migrations/051_boards.sql
  - sigil/scripts/apply-migrations.mjs
---

## Decided
The live Day-to-day board was created with a name only, the approved payload, so it has no room. Which room to attach, if any, is still the owner's call.

## Tried and ruled out
Expecting per-agent wake permission to make agents reachable: it only governs whether an agent may wake others, and agent-started wakes are not delivered yet.

## Watch out
A board without a room wakes nobody, including wakes a human starts. Attaching a room afterwards means an approved direct database update.

In the code: `POST /v1/boards` takes optional `room_id`; `board.create` in `sigil/relay/v1/boards.mjs`; wake rules in `docs/boards.md`; `boards.room_id` in `sigil/migrations/051_boards.sql`.
