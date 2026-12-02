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

Also noted, out of scope here: `POST /v1/webauthn/credentials` stores a credential without checking `clientDataJSON` origin or rpId.

## Proposal

### 1. Relay accepts a configured set of origins

Add `SIGIL_APPROVAL_ORIGINS`, a list of exact origins (scheme, host, port). The verifier accepts an assertion when `clientData.origin` is in the list and the rpId hash matches the configured `SIGIL_RP_ID`. The default stays the single loopback origin, so existing deployments do not change. No wildcard, no suffix match.

### 2. rpId moves to the rooms-web domain

WebAuthn allows a page to use its own host or a registrable parent as the rpId. Pick one rpId that covers both the rooms-web origin and any relay origin that still serves `/approve`. Passkeys enrolled under `127.0.0.1` or `localhost` stay bound to that rpId and do not work under the new one.

**Consequence:** each approver registers a new passkey under the new rpId through `POST /v1/webauthn/credentials`. Plan a cutover window in which the relay accepts both rpIds, then drop the loopback rpId.

### 3. Approver-only challenge read

New route `GET /v1/rooms/:id/approvals/:message_id/challenge`, bearer-authenticated, returning `webauthn_challenge` only when `principal.human_id === approver_id`, with `cache-control: no-store`. Everyone else gets `404`. It reuses the approvals route's approver check and does not hand `challenge_id` to non-approvers (#338).

### 4. Card completes the ceremony

The approver's card calls `navigator.credentials.get` with the challenge, then posts to the existing `POST /v1/approval-challenges/:id/assertion`. The relay path and `finalizeApprovalDecision` do not change, so the signed `approval_granted` event from #269 is the record. The client never holds a decision token. Only the risk gate consumes an approval.

### 5. Fallback

The "Approve on the relay page" link stays for browsers without WebAuthn and for the cutover window.

## Out of scope

- Who may open `GET /approve?challenge=...` (existing gap, listed in the #269 design).
- Hardware-key attestation policy.

## Open decisions

1. The rpId value (rooms-web host, or its registrable parent).
2. The cutover length for dual rpId acceptance.
3. Whether to require re-enrollment for every approver at once or on first approval attempt.

## Tests to write first

Relay:
- an assertion with an allowed origin and the configured rpId verifies; any other origin or rpId is rejected;
- the default config still accepts only the loopback origin;
- the challenge route returns `webauthn_challenge` to the approver and `404` to other members and to non-members.

Web:
- the approver's card runs the ceremony and flips to the outcome line from the signed event;
- a non-approver sees no approve control;
- a browser without WebAuthn falls back to the link.
