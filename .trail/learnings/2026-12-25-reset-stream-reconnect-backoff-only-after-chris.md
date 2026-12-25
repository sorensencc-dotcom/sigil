---
title: "Reset stream reconnect backoff only after a connection lasts, because the relay refuses after the socket opens"
author: Chris
date: 2026-12-25
branch: fix/reconnect-backoff-and-router-window
cost: { minutes: 9, tokens: 243373 }
id: l-04356169
scope: repo
status: active
src: agent
touches:
  - CLAUDE.md
  - docs/agentmail-ingress.md
  - package.json
  - packages/sigil-rooms-web/src/rooms/Timeline.spec.tsx
  - packages/sigil-rooms-web/src/rooms/Timeline.tsx
  - sigil/cli/inbox-watch.test.mjs
  - sigil/cli/memory-repository.membership.test.mjs
  - sigil/cli/memory-repository.mjs
---

## Decided
All stream clients reset their reconnect backoff only once a socket has stayed open for 30 seconds. The relay accepts the upgrade and then closes a refused one, so an open event says nothing about acceptance.

## Tried and ruled out
- Resetting on the first server message. The relay answers ping before authentication finishes, so a pong does not prove acceptance, and a quiet accepted stream sends nothing else.
- Adding a ready frame on the relay: agents talking to an older relay would never reset.

## Watch out
The CLI inbox wait must stop its heartbeat timer when a socket closes. With long reconnect gaps the missed beats add up and it exits as relay unreachable.

In the code: `STREAM_STABLE_MS` in `sigil/cli/agent-daemon.mjs` and `sigil/cli/inbox-wait.mjs`, `STABLE_MS` in `packages/sigil-rooms-web/src/live/socket.ts`; the early ping handler is in `sigil/relay/v1/stream-server.mjs`.
