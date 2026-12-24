---
title: An invitee cannot reach Google sign-in until the edge login in front of the rooms site admits them
author: Chris
date: 2026-12-24
branch: fix/434-google-invitee-signin
cost: { minutes: 1, tokens: 1482 }
id: l-c06369b6
scope: repo
status: active
src: agent
touches:
  - docs/superpowers/plans/2026-10-13-oauth-login-manual-smoke.md
  - sigil/cli/oauth-commands.mjs
---

## Decided
- A live test of sign-in for someone with no GitHub account needs two things outside the code: a Google OAuth client, and a change to the edge login in front of the rooms site so it admits the invitee.
- Revoking one sign-in is not offboarding. The command now warns when another sign-in is still active; suspending the person is what locks them out.

## Tried and ruled out
- Reading the public providers list to see what the relay offers: the edge login answers instead. Ask the relay on loopback.
- Reading the merged code and fake-GitHub end-to-end test as proof: neither covers the edge login.

## Watch out
- Google's Testing publishing status does not require a test-user list when an app asks only for name, email and profile.
- The end-to-end login test needs a built web client, or it waits and then hangs instead of exiting.

In the code:
- `GET http://127.0.0.1:8797/v1/auth/providers`
- `sigil/relay/v1/oauth/google-invitee.pg.test.mjs`, `cmdIdentityRevoke` in `sigil/cli/oauth-commands.mjs`
- `sigil human suspend <human_id>`
- `npm run build` in `packages/sigil-rooms-web` before `sigil/integration/oauth-login.e2e.test.mjs`
