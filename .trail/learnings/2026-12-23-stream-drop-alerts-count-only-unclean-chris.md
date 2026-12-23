---
title: "Stream drop alerts count only unclean agent disconnects, and the live database tests can run on a throwaway Docker database here"
author: Chris
date: 2026-12-23
branch: feat/435-stream-disconnect-alerts
id: l-766fb50e
scope: repo
status: active
src: agent
touches:
  - sigil/relay/v1/stream-server.mjs
  - sigil/cli/health-check-command.mjs
---

## Decided
The health check alerts on agent streams that end without a clean close. Browser drops are counted but never alert, because sleeping laptops cause them. Streams the relay closes itself are excluded explicitly: a peer that never answers the close frame looks the same as a crash. Totals show only to a caller using a loopback Host, because behind a local tunnel the remote address is loopback too.

## Tried and ruled out
- Changing the inbox wait client. It closes and then terminates at once, which looked like it would count as a drop, but measured on Windows the relay still sees a clean close.
- Reusing the relay metrics object: it is created after the stream server, and its observation lists grow without limit.

## Watch out
- One agent that dies and stays down is a single drop, so this alert does not catch it.
- A test that waits for "any drop counted" passes on the wrong socket. Wait for the later socket itself to disappear, then compare exact counts.
- The local live database gate needs Postgres binaries, which this PC lacks. Git Bash also rewrites container paths in Docker arguments.

In the code:
- `disconnectStats` in `sigil/relay/v1/stream-server.mjs`; `checkStreamDisconnects` in `sigil/cli/health-check-command.mjs`.
- Close codes measured: `close()` then `terminate()` gives 1005; `terminate()` or a killed process gives 1006.
- `npm run test:live:local` exits 2 here. Instead start `postgres:16-alpine` with `MSYS_NO_PATHCONV=1`, a database named exactly `sigil_test` (the phase7 setup suite hardcodes it), a spare loopback port and a built `packages/sigil-rooms-web/dist` (the OAuth end-to-end suite serves it), then run `npm run test:live` with `SIGIL_TEST_DATABASE_URL` pointing at it.
