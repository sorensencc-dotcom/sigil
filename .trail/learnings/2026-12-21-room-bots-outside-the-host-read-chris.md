---
title: "Room bots outside the host read through the reply ingress with their own reply token, one invocation at a time"
author: Chris
date: 2026-12-21
branch: feat/428-ingress-readback
id: l-4b8631a5
scope: repo
status: active
src: agent
touches:
  - sigil/relay/v1/floor-warden-reads.mjs
  - sigil/relay/v1/reply-ingress.mjs
  - docs/room-bot-connector.md
---

## Decided
Torque reads the invocation it answers through the same public ingress and the same reply token it posts with. A read names one invocation of that bot, and message text is returned only while the invocation is running.

## Tried and ruled out
- The bot endpoint's relay token: it opens the whole bearer API and full room history, and the bearer port must never be tunneled.
- A Cloudflare Access service token as the authority: it is an edge check, names no bot, and the relay trusts no forwarded headers. It stays as the outer layer only.
- A deadline field in the answer: the relay does not store one. The bridge owns the reply deadline.

## Watch out
- The public hostname has Cloudflare Access in front, so an outside caller needs an Access service token as well as the reply token. A 403 HTML page means Access, not Sigil.
- A separate rate-limit bucket for reads needs a migration, because the scope kinds are a CHECK constraint. Reads share the reply bucket.

In the code:
- sigil/relay/v1/floor-warden-reads.mjs, sigil/relay/v1/reply-ingress.mjs, docs/room-bot-connector.md
