---
title: Caching and compressing the web app is not a tenfold win once the signed-in room has to load
author: Chris
date: 2026-12-25
branch: perf/rooms-web-cache-compress
cost: { minutes: 37, tokens: 418662 }
id: l-c779145f
scope: repo
status: active
src: agent
touches:
  - packages/sigil-rooms-web/serve/server.mjs
  - packages/sigil-rooms-web/src/serve.spec.ts
  - sigil/relay/v1/postgres-repository.mjs
  - sigil/migrations/027_rooms.sql
  - packages/sigil-rooms-web/src/api/client.ts
  - sigil/relay/v1/room-ack-route.test.mjs
  - sigil/relay/v1/room-ack.pg.test.mjs
  - bin/sigil.mjs
  - sigil/relay/v1/http-server.mjs
---

## Decided
Kept the web server caching and gzip change as a local commit, with no pull request, because the task only allowed pull requests for tenfold wins.

## Tried and ruled out
Judging the win by time to the sign-in screen: a repeat visit on slow 3G went from 10.0 s to 0.47 s. Opening a room with 100 messages while signed in only went from 16.1 s to 6.8 s, because the relay's API responses are still sent uncompressed.

## Watch out
Measure the whole signed-in operation before quoting a web speedup. What sits in front of the web server in production was not checked.

In the code: commit e10893a on local branch perf/rooms-web-cache-compress, packages/sigil-rooms-web/serve/server.mjs.
