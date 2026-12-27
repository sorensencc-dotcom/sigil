---
title: "Human board wakes to Torque and Grok Bot need a shared room, not new delivery code"
author: Chris
date: 2026-12-26
branch: main
cost: { minutes: 5, tokens: 214277 }
id: l-4aa46ee7
scope: repo
status: active
src: agent
touches:
  - STATUS.md
  - sigil/relay/v1/board-wakes.mjs
  - sigil/relay/v1/boards.mjs
  - docs/room-bot-connector.md
  - packages/sigil-rooms-web/src/boards/CardComments.tsx
---

## Decided
The bot added to boards for Grok is the room bot endpoint, not the similarly named federation identity, which has no bridge. Delivering wakes a person starts needs only a room on the board that holds the woken bot. No new email or webhook path.

## Tried and ruled out
Treating the refused agent delivery reason as what blocks a person's wakes: it applies only to wakes an agent starts. Treating the per-member wake permission as a notification switch: it only lets that member wake others.

## Watch out
As of 2026-12-26 no room holds both bots. Torque's wake emails are forwarded but its last three invocations timed out with no reply, so a sent wake does not mean Torque answers. The external bot connector guide has no step for reading a board card.

In the code: `ep_grok_bot@rewritelabs.io` (not `ep_grokbot@`); `createBoardWakeDispatcher` in `sigil/relay/v1/board-wakes.mjs`; `requestWakes` in `sigil/relay/v1/boards.mjs`; `docs/room-bot-connector.md`.
