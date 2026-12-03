---
title: "New room sub-routes get their own path match, and every new rooms route needs three contract updates"
author: Chris
date: 2026-12-03
branch: feat/255-approval-challenge-route
cost: { minutes: 18, tokens: 216007 }
id: l-80dbab91
scope: repo
status: active
src: agent
touches:
  - sigil/contracts/v1/errors-and-states.json
  - sigil/contracts/v1/relay-api.json
  - sigil/contracts/v1/relay-api.test.mjs
  - sigil/relay/v1/http-server.mjs
  - sigil/relay/v1/room-routes.mjs
  - sigil/relay/v1/room-routes.test.mjs
  - docs/superpowers/specs/2026-12-01-sigil-rooms-in-room-approve-design.md
  - sigil/relay/v1/postgres-repository.mjs
---

## Decided
A new route nested under a room resource (such as a per-approval read) gets its own path regex, checked before the shared room route regex. The shared regex has one action group that several resources share, so adding a word there would let other resources match it too.

## Watch out
Adding any /v1/rooms route also needs three contract updates, or the contract tests fail:
- list the route in the relay API contract;
- bump the pinned count of rooms routes in the contract test;
- add each new error code to the errors-and-states contract.

In the code:
- sigil/relay/v1/room-routes.mjs: `challengeMatch` sits before `const match = path.match(...)`
- sigil/contracts/v1/relay-api.json, sigil/contracts/v1/errors-and-states.json
- sigil/contracts/v1/relay-api.test.mjs: `assert.equal(rooms.length, 25)`
