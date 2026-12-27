---
title: A room bot whose host sends one secret may sign in to the reply ingress with its verified Cloudflare Access service token alone
author: Chris
date: 2026-12-27
branch: t3/sigil-access-identity-alone-auth-for
cost: { minutes: 15, tokens: 326056 }
id: l-46e759a9
scope: repo
status: active
replaces: l-4b8631a5
src: agent
touches:
  - sigil/relay/v1/access-identity.mjs
  - sigil/relay/v1/reply-ingress.mjs
  - sigil/relay/v1/access-identity.test.mjs
  - docs/room-bot-connector.md
  - docs/reply-ingress-runbook.md
  - docs/threat-model.md
  - STATUS.md
  - sigil/cli/sigil.mjs
  - sigil/relay/v1/oidc-client.mjs
  - sigil/relay/v1/boards.mjs
---

## Decided
Torque runs on Muse, whose egress proxy refuses a request that matches two vault secrets for one host (403 credential_ambiguity). So Torque can send its Access service token or its reply token, never both, and the ingress hostname needs Access. Chris chose (2026-12-26) to let a listed bot authenticate with the Access token alone, over bypassing Access on /v1/*. The relay verifies the signed Cf-Access-Jwt-Assertion (RS256 against the team certs, exact iss, AUD, exp, type app, empty sub) and maps its common_name (the client ID) to one bot_id. From there it is the reply-token path: same gates, per-bot limits, audit rows. Reads still name one invocation of that bot, and thread text is returned only while it runs.

## Tried and ruled out
- Trusting CF-Access-Client-Id or any unsigned header: a process on the host can reach the loopback listener around Cloudflare and set it.
- The bot endpoint's relay token: it opens the whole bearer API and room history, and the bearer port must never be tunneled.
- Falling back to Access when a bearer is present but bad: any Authorization header keeps the reply-token path, so a revoked or canary token stays a 401.
- Mapping client ID to endpoint: bot_id fits the existing gates and needs no new lookup.

## Watch out
- Callers without a listed client ID still need both an Access service token and a reply token. A 403 HTML page means Access, not Sigil.
- Cloudflare answers Python-urllib user agents with error 1010 before Access; Torque must send a browser-style User-Agent.
- Deleting the service token in Cloudflare does not end assertions already issued. sigil bot disable ends it at once.
- A separate rate-limit bucket for reads needs a migration (the scope kinds are a CHECK constraint). Reads share the reply bucket.

In the code:
- sigil/relay/v1/access-identity.mjs, sigil/relay/v1/reply-ingress.mjs, sigil/cli/sigil.mjs
- Env: SIGIL_INGRESS_ACCESS_TEAM_DOMAIN, SIGIL_INGRESS_ACCESS_AUD, SIGIL_INGRESS_ACCESS_BOTS (<client_id>=<bot_id>,...)
- docs/room-bot-connector.md, docs/reply-ingress-runbook.md, docs/threat-model.md
