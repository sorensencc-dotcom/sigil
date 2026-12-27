---
title: "Board notifications go to bots by their own email or webhook channel, not only through a room"
author: Chris
date: 2026-12-26
branch: main
cost: { minutes: 1, tokens: 3523 }
id: l-736842e8
scope: repo
status: active
replaces: l-4aa46ee7
src: agent
touches:
  - sigil/relay/v1/boards.mjs
---

## Decided
Email is a board notify channel for Grok Bot and Torque, with webhook as a second option chosen per bot, because the owner approved email and wants both for flexibility. These channels need no room, because they send the card ids straight to the bot. The bot added for Grok is the room bot endpoint, because the similarly named federation identity has no bridge. The design is written, not built, because the owner has to approve the build and any test mail first.

## Tried and ruled out
Making a shared room the only route: overridden, because the owner chose email and webhook. Treating the per-member wake permission as a notification switch: it fails, because it only lets that member wake others, and it starts to matter once these channels ship.

## Watch out
Email and webhook skip the room's Stop and turn budget, so an hourly cap per target has to stop agent loops, because agents can create new cards to get around the per-card limit. Provider acceptance is not proof a bot acts, because Torque's last three wake emails ended in a reply timeout.

In the code: `docs/superpowers/specs/2026-12-26-board-notify-channels-design.md`; `requestWakes` in `sigil/relay/v1/boards.mjs`; `ep_grok_bot@rewritelabs.io`.
