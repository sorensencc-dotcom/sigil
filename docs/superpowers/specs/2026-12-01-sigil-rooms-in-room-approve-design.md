# Sigil rooms: approve inside the room (#255)

Status: proposal, docs only. No code ships with this PR. Date: 2026-12-01.

## Decision

2026-12-01, Chris (Tier 1): amend the AG-UI spec, section 8 step 2, so a rooms-web client may complete the WebAuthn ceremony in place. This document sets the conditions. It also records a blocker found while checking the issue against main: the approval ceremony is bound to the relay's loopback origin.

## Problem

Option A (shipped in #269) opens the relay's `/approve` page from the room's approval card. Option B keeps the approver in the room: the card runs the ceremony and the relay leaves a signed record (plan story 24).

The issue lists #242 to #245 as blockers. All four are closed. Three other blockers remain.

## Findings on main (checked 2026-12-01)

1. **Origin and rpId are loopback.** `sigil/cli/sigil.mjs:644` builds `relayOrigin` as `http://127.0.0.1:<port>`. `verifyWebAuthnAssertion` (`sigil/relay/v1/approval-ceremony.mjs:88`) requires `clientData.origin === relayOrigin` and hashes the rpId from that hostname. A page on the rooms-web origin produces a different origin and cannot request that rpId, so every in-room assertion fails today.
2. **No approver-facing challenge read.** The room approvals route returns `challenge_id` and `approval_url` to the approver, but nothing returns the `webauthn_challenge` for a client to sign except the `/approve` page itself.
3. **Spec forbade client completion.** Section 8 step 2 said so. The amendment in this PR lifts that, within the conditions below.
4. **Origin is checked twice, once from unsigned input.** Besides the signed-data check at `approval-ceremony.mjs:88`, `verifyWebAuthnApproval` runs a policy check (`approval-ceremony.mjs:145`) on `assertion.origin`, `assertion.rpId` and `assertion.userVerified`. The assertion route fills those from the posted JSON body first and from the signed data only as a fallback (`http-server.mjs:248-250`). Today the signed-data check still guards the default path, but an origin list added only to the policy check would trust a value the client wrote.
5. **The assertion route has no browser CORS.** `POST /v1/approval-challenges/:id/assertion` is matched before the auth gate (`http-server.mjs:200`), and `applyBrowserCors` runs later (`http-server.mjs:406`). A rooms-web page on another origin gets no CORS headers and no preflight answer, so the browser blocks the post before the relay sees it.
6. **To check: loopback rpId in a browser.** The `/approve` page calls `navigator.credentials.get` without an `rpId` (`approval-ui.mjs:150`), so the browser uses the page's host. WebAuthn requires the rpId to be a domain, and browsers refuse an IP address such as `127.0.0.1`. If so, the relay page may not complete a ceremony in a browser today either. Confirm on a real browser before planning the cutover around existing loopback passkeys.

Also noted, out of scope here: `POST /v1/webauthn/credentials` stores a credential without checking `clientDataJSON` origin or rpId.

## Proposal

### 1. Relay accepts a configured set of origins

Add `SIGIL_APPROVAL_ORIGINS`, a list of exact origins (scheme, host, port). The verifier accepts an assertion when `clientData.origin` is in the list and the rpId hash matches the configured `SIGIL_RP_ID`. The default stays the single loopback origin, so existing deployments do not change. No wildcard, no suffix match.

Both checks (finding 4) use the list. Both read the origin from the signed `clientDataJSON` and the user-verified flag from the signed `authenticatorData`. The rpId is a policy value, the configured `SIGIL_RP_ID`: the verifier hashes it and compares that with the signed rpId hash in `authenticatorData`, because an assertion carries only the hash. The route stops taking `origin`, `rp_id`, `rpId` and `userVerified` from the request body.

`createRelayServer` already accepts an `rpId` option, but `sigil/cli/sigil.mjs` passes none today, so the route falls back to the relay hostname. This change reads `SIGIL_RP_ID` in the CLI and passes it as `rpId`.

Every page that runs the ceremony passes the configured rpId to `navigator.credentials.get` as `publicKey.rpId`. The `/approve` page omits it today (`approval-ui.mjs:150`), so the browser uses the page host, which fails whenever the configured rpId is a registrable parent of that host.

### 1b. CORS on the assertion route

Answer the preflight and set CORS headers on `POST /v1/approval-challenges/:id/assertion` for origins in `SIGIL_APPROVAL_ORIGINS` only (finding 5). The route stays unauthenticated, as it is for the `/approve` page; the signed assertion is the authorization. A deployment that serves rooms-web and the relay from one origin through a proxy needs no CORS, and the design should say which of the two it targets.

### 2. rpId moves to the rooms-web domain

WebAuthn allows a page to use its own host or a registrable parent as the rpId. Pick one rpId that covers both the rooms-web origin and any relay origin that still serves `/approve`. Passkeys enrolled under `127.0.0.1` or `localhost` stay bound to that rpId and do not work under the new one.

**Consequence:** each approver registers a new passkey under the new rpId through `POST /v1/webauthn/credentials`. Plan a cutover window in which the relay accepts both rpIds, then drop the loopback rpId.

### 3. Approver-only challenge read

New route `GET /v1/rooms/:id/approvals/:message_id/challenge`, bearer-authenticated, returning `webauthn_challenge` only when `principal.human_id === approver_id`, with `cache-control: no-store`. Everyone else gets `404`. It reuses the approvals route's approver check and does not hand `challenge_id` to non-approvers (#338).

### 4. Card completes the ceremony

The approver's card calls `navigator.credentials.get` with the challenge, then posts to the existing `POST /v1/approval-challenges/:id/assertion`. The relay path and `finalizeApprovalDecision` do not change, so the signed `approval_granted` event from #269 is the record. The client never holds a decision token. Only the risk gate consumes an approval.

### 5. Fallback

The "Approve on the relay page" link stays for browsers without WebAuthn and for the cutover window. It works with passkeys enrolled under the new rpId only when `/approve` is served from an origin that rpId covers. A relay page left on its loopback origin cannot use them, so it is a fallback for loopback passkeys only, if those work at all (finding 6).

## Out of scope

- Who may open `GET /approve?challenge=...` (existing gap, listed in the #269 design).
- Hardware-key attestation policy.

## Open decisions

1. The rpId value (rooms-web host, or its registrable parent). If finding 6 holds, today's loopback passkeys never worked in a browser, and the cutover in section 2 may have nothing to carry over.
2. The cutover length for dual rpId acceptance.
3. Whether to require re-enrollment for every approver at once or on first approval attempt.

## Tests to write first

Relay:
- an assertion with an allowed origin and the configured rpId verifies; any other origin or rpId is rejected;
- the default config still accepts only the loopback origin;
- with `SIGIL_RP_ID` set to a registrable parent of the page host, an assertion made with that `publicKey.rpId` verifies, and the CLI passes the value through;
- an `origin`, `rp_id` or `userVerified` in the request body changes nothing: the policy check reads the signed data only;
- a preflight from an allowed origin gets CORS headers on the assertion route; any other origin gets none;
- the challenge route returns `webauthn_challenge` to the approver and `404` to other members and to non-members.

Web:
- the approver's card runs the ceremony and flips to the outcome line from the signed event;
- a non-approver sees no approve control;
- a browser without WebAuthn falls back to the link.
