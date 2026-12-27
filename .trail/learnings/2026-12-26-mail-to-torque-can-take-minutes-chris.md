---
title: "Mail to Torque can take minutes to show up, so a missing message is not a block"
author: Chris
date: 2026-12-26
branch: docs/status-2026-12-26
cost: { minutes: 24, tokens: 74306 }
id: l-e6b6b5a0
scope: repo
status: active
src: agent
touches:
  - CHANGELOG.md
  - STATUS.md
  - docs/rooms-mcp-connector.md
  - sigil/contracts/v1/compact-room-message.mjs
  - sigil/contracts/v1/compact-room-message.test.mjs
  - docs/service-config.md
  - docs/threat-model.md
  - sigil/cli/service-config.mjs
  - sigil/cli/service-config.test.mjs
  - sigil/cli/sigil.mjs
---

## Decided
Check Torque's mailbox again after several minutes before treating a wake email as lost, because mail became visible only after Torque's first checks. Its reply timeouts point at the path back to the relay, because delivery itself works.

## Tried and ruled out
Blaming the sender or its DNS was ruled out, because both test mails turned out to have arrived. Blaming the wake email's wording was ruled out for the same reason.

## Watch out
Provider acceptance does not show that a bot read the card, because reading needs working relay credentials on the bot's side.

In the code: wake mail is sent by `sigil/bridges/v1/email-transport.mjs`; Torque reads back through `sigil/relay/v1/reply-ingress.mjs` behind Cloudflare Access.
