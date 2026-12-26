---
title: The welcome page shows its request-access form only when the relay says it takes requests
author: Chris
date: 2026-12-26
branch: feat/welcome-login-page
id: l-919f12eb
scope: repo
status: active
src: agent
touches:
  - packages/sigil-rooms-web/src/pages/startUrl.ts
  - packages/sigil-rooms-web/serve/server.mjs
---

## Decided
Until the relay takes access requests, signed-out visitors are told to email for access. The form turns on only when the public sign-in providers list reports that requests are accepted, so the web change can ship before the backend and no extra request or relay-side web change is needed. The designed contract named the endpoint and fields but no on-switch, so this signal was chosen on the web side.

## Tried and ruled out
Probing the endpoint and reading a 404: it costs a request on every visit and cannot tell an older relay from a broken route.

## Watch out
- The backend work is not finished when the endpoint exists. It must also report the flag, or the form never appears.
- The bot check is only a hidden placeholder. Adding it needs a site key, a token in the request body, and script and frame allowances in the web server's content security policy.

In the code:
- Flag: `access_requests: true` in `GET /v1/auth/providers`, read by `parseAccessRequests` in `packages/sigil-rooms-web/src/pages/startUrl.ts`.
- Endpoint: `POST /v1/access-requests` with `{name, email, why}`, form in `src/pages/RequestAccess.tsx`.
- CSP: `packages/sigil-rooms-web/serve/server.mjs`.
