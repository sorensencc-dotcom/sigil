---
title: "A board email has to tell the bot how to read and answer the card, not only which card"
author: Chris
date: 2026-12-26
branch: main
cost: { minutes: 1, tokens: 1904 }
id: l-be092b29
scope: repo
status: active
src: agent
touches:
  - docs/room-bot-connector.md
---

## Decided
The id-only board email also carries fixed steps for reading the card and posting a comment, without any credential, because a bot that gets only ids does not act. The answer goes on the card as a comment, because the board is the record and the sender domain cannot receive mail.

## Tried and ruled out
Sending only the card and board ids to the Grok bot: it failed with no card read, while the same mail with the steps led to a read and a correct comment within minutes. Sending card text in the mail was not needed, because the bot can read it through the relay.

## Watch out
Provider acceptance is not delivery, because some recipients drop mail without any bounce; count a test only when the bot reads the card or comments on it.

In the code: `docs/superpowers/specs/2026-12-26-board-notify-channels-design.md`; `docs/room-bot-connector.md` board section.
