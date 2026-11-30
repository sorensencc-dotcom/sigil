---
title: "The approval page shows only the action hash, never the held message, because anyone with the link can open it"
author: Chris
date: 2026-11-30
branch: fix/338-approve-no-preview
id: l-d6d42102
scope: repo
status: active
src: agent
touches:
  - sigil/relay/v1/approval-ui.mjs
  - sigil/relay/v1/approval-ui.test.mjs
  - sigil/relay/v1/http-server.mjs
---

## Decided
- The /approve page does not show the held envelope (action type, capabilities, conversation, recipient or body). GET /approve is served before the relay's auth gate, so anyone holding the challenge id could read held content (issue #338). The page shows only the target endpoint, action hash, challenge id and expiry, and tells the approver to match the hash against their agent.
- The response carries cache-control: no-store, including the expired-challenge page.
- This replaces the page part of the 2026-11-21 envelope-binding learning. The binding itself (relay verifies and stores the signed envelope) still holds; only the display is gone.

## Tried and ruled out
- Requiring a signed-in approver session before rendering the preview: correct long term, but it needs an auth design decision first. Revisit it if approvers need to see details on the page again.

In the code:
- Page: renderApprovalPage in sigil/relay/v1/approval-ui.mjs
- Header: GET /approve branch near the top of createRelayServer in sigil/relay/v1/http-server.mjs
- Tests: sigil/relay/v1/approval-ui.test.mjs ("does not reveal the held envelope")
