---
title: "Email is the default way boards reach any agent, and webhook is the upgrade for capable ones"
author: Chris
date: 2026-12-26
branch: main
cost: { minutes: 1, tokens: 13176 }
id: l-a948fceb
scope: repo
status: active
replaces: l-736842e8
src: agent
touches:
  - sigil/relay/v1/boards.mjs
---

## Decided
Email is the default and fallback board notify channel for every agent, because the owner sees it as a universal agent bus: an agent with limited ability can still act on mail. Webhook is the upgrade for a receiver that can verify signed requests. Email bodies are ids only by default, and carry an instruction and card text only for a receiver that cannot call the relay, because card text then leaves the host. The design is written, not built, because the owner has to approve the build and any test mail.

## Tried and ruled out
A shared room as the only route: overridden, because the owner chose email and webhook. Treating email as authority: ruled out, because a receiver that cannot call the relay can only check the sender, so the relay stays the source of truth and nothing destructive follows from a mail alone.

## Watch out
Email and webhook skip the room's Stop and turn budget, so an hourly cap per target is needed, because agents can create new cards to get past the per-card limit. Provider acceptance is not proof a bot acts, because Torque's last three wake emails ended in a reply timeout.

In the code: `docs/superpowers/specs/2026-12-26-board-notify-channels-design.md`; `requestWakes` in `sigil/relay/v1/boards.mjs`; `ep_grok_bot@rewritelabs.io`, not `ep_grokbot@`.
