---
title: "Approval checks read origin and user-verified only from the signed WebAuthn data, never the request body"
author: Chris
date: 2026-12-02
branch: feat/255-relay-approval-origins
cost: { minutes: 52, tokens: 171122 }
id: l-55d2db9b
scope: repo
status: active
src: agent
touches:
  - docs/service-config.md
  - sigil/cli/service-config.mjs
  - sigil/cli/service-config.test.mjs
  - sigil/cli/sigil.mjs
  - sigil/cli/relay-up-browser.test.mjs
  - sigil/relay/v1/approval-ceremony.mjs
  - sigil/relay/v1/approval-origins.test.mjs
  - sigil/relay/v1/approval-ui.mjs
  - sigil/relay/v1/approval-ui.test.mjs
  - sigil/relay/v1/http-server.mjs
---

## Decided
The assertion route builds the verifier input from a fixed list of fields. Origin comes from the signed clientDataJSON, the user-verified flag from the signed authenticatorData, and rpId from relay config. A configured approval origin list replaces the default (the relay's own origin), so the relay origin has to be on the list for /approve to keep working.

## Tried and ruled out
Spreading the request body into the verifier: any new verifier parameter (such as an origin list) could then be set by the client unless it came after the spread.

## Watch out
The assertion route sits before the auth gate and the general browser CORS hook, so it answers CORS itself, for approval origins only. --browser-origin does not cover it.

In the code: sigil/relay/v1/http-server.mjs (assertion route, resolveApprovalOrigins), sigil/relay/v1/approval-ceremony.mjs (acceptedOrigins), CLI --approval-origin / SIGIL_APPROVAL_ORIGINS and --rp-id / SIGIL_RP_ID, service config approval_origins / rp_id. Tests: sigil/relay/v1/approval-origins.test.mjs.
