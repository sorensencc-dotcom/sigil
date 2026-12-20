# TODOS

## Optimistic concurrency (CAS) on `resolvePeer`/peer-relay upserts

**What:** Add compare-and-swap semantics (e.g. compare `updatedAt` on write, reject/retry on mismatch) to `upsertPeer` in both `createMemoryRepository` and `PostgresRepository`, so two concurrent `resolvePeer`/`rotatePeer` calls for the same domain can't silently last-write-win.

**Why:** `resolvePeer` is a plain read → fetch → write with no lock. Two concurrent invocations for the same domain (e.g. an operator running two terminal commands, or a future automated caller) could interleave and have the second write clobber the first without either side knowing.

**Pros:** Correctness under concurrent invocation; a real correctness guarantee instead of "probably fine because nobody does that."

**Cons:** Complicates the simplest CRUD method in the peer-relay repository surface, for a race that has no current trigger — `resolvePeer` only runs from manual CLI invocation today (no background poller, no hot-path caller, per the 2026-08-25 plan's Global Constraints).

**Context:** Surfaced by Codex outside-voice during `/plan-eng-review` of `docs/superpowers/plans/2026-08-25-sigil-inter-relay-trust-discovery.md`. Low priority today; revisit if a future sub-project (#3 routing, or an automated peer-refresh poller) adds a caller where concurrent resolves become realistic.

**Depends on:** Nothing blocking — but most valuable once something other than a human at a terminal calls `resolvePeer`.

---

## Federated `stream_seq` + signed per-stream checkpoint

**What:** Design a relay-signed, monotonic per-`(sender_endpoint_id, conversation_id)` checkpoint that a receiving relay can cryptographically verify (Ed25519 over `{conversation_id, sender_endpoint_id, seq, prev_hash, count}` or similar), then extend FIX-style gap detection and `session.resend_request` fulfilment across the federation hop.

**Why:** The FIX session layer (Plan 1) assigns `stream_seq` for **local conversations only**. Federated envelopes get no `stream_seq`, so a receiver behind a different relay has no gap detection or resend recovery for cross-relay conversations. The reason it is deferred: a relay-assigned sequence number sits outside the sender's envelope signature, so a receiving relay currently has no way to verify that the assigning relay's numbering is gap-free and monotonic. A buggy or hostile relay could induce spurious `session.resend_request` traffic, or silently drop a message and paper over it with a `sequence_reset` frame the receiver cannot authenticate. `sigil/migrations/016`–`017` and the `relay/v1/` module list confirm no such signed per-stream manifest exists today (federation is `peer_relays` trust pins + `federation_outbox` queue jobs + `federation-reaper`).

**Pros:** Closes the one real integrity gap in the FIX session layer; makes reliable ordered agent messaging work across relays, not just within one.

**Cons:** New signing surface that needs its own security review; the verification path and key management add real complexity. Only matters once federation is actually carrying conversation traffic in production.

**Context:** Surfaced as finding A1 during `/plan-eng-review` of the FIX session layer design (Approach A). The user chose "scope Plan 1 to single-relay" over building the checkpoint inside Plan 1. Prior learning `tofu-rotation-grace-public-key-not-proof` (2026-08-25) applies: relay-assigned data a receiver cannot verify is a trust gap, not a detail.

**Depends on:** Plan 1 (local `stream_seq` + async resend) shipped; federation carrying real conversation traffic.

---

## `business.reject` NAK envelope (FIX session layer, Plan 2)

**What:** New `business.reject` (a.k.a. `session.reject`) envelope type carrying `ref_message_id`, `ref_message_type`, `ref_stream_seq`, a fixed `reason_code` enum (`UNSUPPORTED_MSG_TYPE`, `UNKNOWN_REF`, `INVALID_BODY`, `PRECONDITION_FAILED`, `NOT_AUTHORIZED`, `OTHER`), and free-text `reason_text`. Relay validates the rejecter actually received `ref_message_id` (repository-backed cross-reference, same pattern as the `task.result` check in `accept-envelope.mjs`), delivers it into the conversation addressed to the original sender, drives the referenced delivery to `delivery_rejected` (state already exists, migration 001), and pushes a `delivery.receipt` carrying the `reason_code`.

**Why:** Completes the FIX session layer. Today a recipient that deterministically refuses a message has no structured way to say so — `processing_failed` means "tried and crashed, retryable"; `business.reject` means "refused deterministically, fix the message, do not retry." Split out of Plan 1 (decision D1) because it shares nothing with the sequence-recovery machinery except the audit-event pattern, and bolting it on doubled the new-message-type surface of Plan 1.

**Pros:** ~3 files, additive, low risk. Gives senders a clear deterministic-refusal signal distinct from transient failure. Mirrors FIX `BusinessMessageReject`.

**Cons:** Another spec + plan + review cycle instead of one.

**Context:** §4 of the FIX session layer design (Approach A). Full design text drafted in the 2026-09-08 brainstorming session. Deferred to Plan 2 during `/plan-eng-review` (D1: split seq-recovery from NAK).

**Depends on:** Plan 1 — needs the receipt-channel `stream_seq` plumbing and the generalized `relay_jobs` queue in place first.

---

## `sigil session-status <conversation>` operator CLI — CLOSED 2026-12-11

**What:** A read-only CLI command that reports, for one conversation: each sender's `stream_seq` high-water mark, any known unrecovered gaps, outstanding `session.resend_request` entries, and `relay_jobs` rows scoped to that conversation.

**Why:** Plan 1 adds per-`(sender, conversation)` sequencing, gap detection, and an async resend queue. When a specific conversation misbehaves, an operator currently has to hand-write SQL against `envelopes`, `stream_sequences`, and `relay_jobs` to see its session state. A single command makes the session layer inspectable.

**Pros:** Turns per-conversation debugging from a SQL exercise into one command; complements the fleet-level observability metrics (which answer "is it working overall" but not "what is wrong with conversation X").

**Cons:** One more CLI subcommand and repository query to maintain; not needed to ship Plan 1, and low value until the session layer is in real use.

**Context:** Surfaced as a SELECTIVE EXPANSION cherry-pick candidate during `/plan-ceo-review` of the FIX session layer design. Deferred (option B) — the fleet-level observability surface was accepted into Plan 1 scope and covers the "is it working" question; this is the per-conversation drill-down, wanted once real traffic makes that a recurring need.

**Effort:** S (human ~half day / CC ~20min). **Priority:** P3.

**Depends on:** Plan 1 shipped (needs `stream_sequences`, `relay_jobs`, and the resend-request records to query).

**Closed 2026-12-11:** Added `sigil session-status <conversation> [--database-url url] [--json]` (`sigil/cli/session-status-command.mjs`, wired into `sigil/cli/sigil.mjs`), backed by the read-only `getSessionStatus(conversationId)` method on `PostgresRepository` (`sigil/relay/v1/postgres-repository.mjs`) and `createMemoryRepository` (`sigil/cli/memory-repository.mjs`) via the shared `buildSessionStatus` helper (`sigil/relay/v1/session-status.mjs`). Reports per-sender `stream_seq` high-water marks, unrecovered gaps (non-`done` `resend` jobs and unrequested sequence holes in `envelopes`), outstanding `session.resend_request` jobs (`pending`/`processing`), and conversation-scoped `relay_jobs` metadata (without envelope bodies, sender keys, claim tokens, or directory payloads). Regression tests in `sigil/relay/v1/session-status.test.mjs` and `sigil/cli/session-status-command.test.mjs`.

---

## Control-protocol peer-state and revocation gossip over `/sigil/control/1.0.0`

**What:** Implement gossip messages for peer-state updates and revocation claims over the existing `/sigil/control/1.0.0` protocol alongside the heartbeat service already shipped in the libp2p transport driver.

**Why:** The libp2p transport driver spec (§8) lists peer-state and revocation gossip alongside heartbeat as control-layer features. The 2026-09-20 plan only shipped heartbeat to meet the Phase-1 gates; peer-state and revocation gossip were deferred because they require a gossip topology design and a trust model for revocation claims not included in this plan.

**Pros:** Completes the control-protocol surface when peer-relay federations need distributed state synchronization and certificate revocation signaling.

**Cons:** Requires separate design work (gossip topology, revocation-trust model) before implementation. Not automatable in the `node --test` in-process suite — real testing requires multi-process/multi-host verification.

**Context:** Found and deferred during Task 8 of the 2026-09-20 libp2p transport driver SDD plan. Heartbeat-only pathway is sufficient for Phase 1; gossip is Phase 2.

**Depends on:** A separate gossip-topology and revocation-trust design document approved before implementation begins.

---

## Multi-host/multi-worktree verification of mDNS and Kademlia discovery, and adversarial Noise-mismatch rejection

**What:** Test mDNS peer discovery across separate worktrees or machines, Kademlia DHT provider lookup across networks, Noise XX handshake rejection of a mismatched PeerID under adversarial conditions (not just application-level registry mismatch), and reconnect/retry behavior after a dropped stream.

**Why:** The libp2p transport driver has unit and single-process integration tests for PeerId derivation, framing, authenticated dial, and data-protocol round trips. Multi-process and cross-machine discovery, and adversarial protocol-level rejections, are not automatable in the `node --test` in-process suite. These are spec §10 Phase-2 conformance gates.

**Pros:** Closes the verification gap between in-process unit tests and real distributed deployment conditions.

**Cons:** Requires a real multi-process or multi-host test environment outside the node --test harness. High setup cost; likely deferred until Phase 2 acceptance criteria are finalized.

**Context:** Documented in STATUS.md "Not verified" section as a known limitation of the in-process test suite. Found during Task 8 of the 2026-09-20 plan.

**Depends on:** Multi-process/multi-host test environment provisioning; Phase 2 gates acceptance.

---

## `sigil relay up --p2p`'s default listen address is loopback-only

**What:** Evaluate and consider changing or prominently documenting the default `--p2p-listen` address (`/ip4/127.0.0.1/tcp/0`, loopback-only) before the libp2p transport is shipped to production relay operators.

**Why:** The default configuration is safe for local development and in-process testing (no unintended network exposure), but real cross-machine peer-to-peer federation requires an explicit `--p2p-listen /ip4/0.0.0.0/tcp/<port>` override or similar. Relay operators who deploy without reading the docs will find `--p2p` silently non-functional for cross-machine scenarios.

**Pros:** Choosing a more permissive default (or documenting the loopback default prominently) avoids operator confusion and misconfiguration. Loopback-only is the safe choice if underutilization is preferred to unexpected exposure.

**Cons:** More permissive defaults increase the attack surface if an operator misconfigures mDNS or Kademlia on a public network. Loopback-only is the conservative choice, but requires documentation or a non-obvious flag.

**Context:** Identified during Task 8 (CLI wiring and default multiaddr selection) of the 2026-09-20 plan. Documented in the brief and STATUS.md as a known limitation of the current wiring.

**Depends on:** Production deployment decision and documentation strategy — can defer until Phase 1 shipping, but should be resolved before wide operator adoption.

---

## libp2p transport driver: final-review residual hardening items (m7, m8) — CLOSED 2026-09-21

**What:** Remaining non-blocking findings from the 2026-09-20 libp2p transport driver plan's final whole-branch review, parked rather than fixed in the mandatory fix wave (which addressed M1-M3, m1, m6 only). All items (m2-m5, n1, n2, m7, m8) are now closed.

**Why:** None of these are blocking — the final reviewer's verdict was NEEDS FIX WAVE for M1-M3 only, with m1/m6 recommended as cheap bundles; everything else was explicitly marked "safe to triage into TODOS.md."

**Closed 2026-09-20 (m7):** `sigil relay up --p2p` now accepts `--p2p-no-mdns` to disable mDNS advertisement while keeping the data/control protocols and any explicit `--p2p-listen` dial-in address. Default unchanged (mDNS still on with `--p2p`). See `sigil/cli/sigil.mjs`'s `createP2pHost` call site and the `--p2p-no-mdns flag wires enableMdns: false into createP2pHost` regression test in `relay-up-p2p.test.mjs`.

**Closed 2026-09-21 (m8):** p2p-accepted envelopes were invisible to relay observability relative to HTTP. Fixed by:
- `sigil/cli/sigil.mjs`'s `--p2p` block now passes the SAME `relayLogger`/`relayMetrics` instances the HTTP transport gets at the `createRelayServer` call site into `wireDataProtocol`'s options (not a second, separately-constructed logger/metrics pair) — this file already builds one shared logger/metrics per relay process for both transports, so there was no real "which instance" decision to make once that was checked.
- `sigil/relay/v1/transport-libp2p/p2p-data-protocol.mjs`'s data-protocol handler now mints a `crypto.randomUUID()` `request_id` per inbound stream (mirroring `http-server.mjs`'s fallback for a request with no `x-sigil-request-id` header) and threads it through `acceptEnvelopeAsync` and both success/rejection response bodies.
- Regression test: `m8: a p2p-accepted envelope gets a generated request_id and is visible to the wired logger/resendMetrics` in `p2p-data-protocol.test.mjs`.

**Context:** Full detail and file:line references in the final review at `.superpowers/sdd/2026-09-20-sigil-libp2p-transport-driver/final-review.md` (deleted with the plan workspace after merge — see git history on branch `worktree-sigil-libp2p-transport` if this workspace is gone).

---

## Closed 2026-09-20: libp2p hardening m2-m5, n1, n2

Fixed in commit on `main` following the 2026-09-20 libp2p transport driver merge:
- m2: `frame-codec.mjs` gained `readOneFrameWithTimeout` (10s default, configurable via `options.readTimeoutMs`); both `p2p-data-protocol.mjs` and `p2p-control-protocol.mjs` now abort a stream that never sends a frame in time. Regression test in `p2p-control-protocol.test.mjs`.
- m3: `sendEnvelope`, `ping`, and both protocol handlers now call `rawStream.close()` (falling back to `.abort()`) after one round trip.
- m4: `p2p-control-protocol.mjs`'s handler now has a `try/catch`/`finally` matching the data protocol's shape.
- m5 (rescoped): `p2p-data-protocol.mjs`'s own catch block now only forwards `error.message` to the remote peer when the error carries `.code` (i.e. came from this file's own `reject()` calls); an unexpected throw gets a generic `INVALID_ENVELOPE` / "Envelope rejected" response instead. Regression test in `p2p-data-protocol.test.mjs`.
  - **New finding surfaced while fixing m5 — CLOSED 2026-09-21:** `acceptEnvelopeAsync`'s own `toResponse` (`sigil/relay/v1/accept-envelope.mjs`) echoed `error.message` verbatim for *any* caught error, including an unexpected internal exception (e.g. a `persist`/repository throw with no `.code`, or a raw Postgres error whose own `.code` like `23505` is not one of this module's reject codes) — shared with the HTTP transport, not p2p-specific. Fixed: `toResponse` now only echoes `code`/`message`/`details` verbatim when `error.code` is one of this file's own `statusByCode` keys (i.e. came from this module's own `reject()` calls); any other error returns a generic `500 INTERNAL_ERROR` / `"Internal error"` body and is logged server-side via `options.logger?.error` instead. Mirrors the p2p transport's identical known-code-only forwarding rule (m5). Regression tests: `accept-envelope.test.mjs` ("an unexpected persist error does not leak error.message to the caller", "...is logged server-side via options.logger", "a Postgres error with its own .code is not echoed as if it were a sigil reject code"); `http-server.test.mjs`'s "HTTP relay does not notify when durable persistence fails" updated to assert the new 500/INTERNAL_ERROR contract instead of the old 400/raw-message leak.
- n1: `p2p-host.mjs`'s deviation comment now documents the dropped explicit `await node.start()`.
- n2: all ten libp2p-family dependencies in `package.json` are now exact-pinned (matching repo convention — confirmed by `sigil-dep-audit.mjs`, which flags `^` ranges as loose and now reports zero for this dependency family).

---

## Flaky test: `sigil relay up --p2p logs a listen multiaddr` (`sigil/cli/relay-up-p2p.test.mjs`)

**What:** Under the full repo `node --test` suite (many files running concurrently), this test intermittently fails with `Error: timed out waiting for a p2p listen multiaddr` (its own 5s wait). Standalone (`node --test sigil/cli/relay-up-p2p.test.mjs`), it has passed every time observed. The same full-suite CPU contention also made a new libp2p regression test (`m2` in `p2p-control-protocol.test.mjs`) fail once until its wait margin was widened to 8s.

**Why:** The test spawns a real `sigil relay up --p2p` child process and waits for its stdout to print a listen multiaddr. Under full-suite parallel load (many concurrent libp2p hosts across other test files), process spawn + libp2p startup can apparently exceed the test's fixed 5s wait, even though the same startup completes in under 2s in isolation.

**Pros:** A wider timeout (or a load-aware retry) removes false-negative pre-push failures that have already required a manual re-run twice in one session (2026-09-20).

**Cons:** Masking timing flakiness with a bigger timeout doesn't fix the underlying contention; a genuinely broken/hung `--p2p` startup would also take longer to fail loudly.

**Context:** Observed twice during the 2026-09-20 libp2p transport driver and hardening-batch push gates; both times a standalone re-run of the same test passed immediately.

**Depends on:** None — widen the wait window (e.g. match the `m2` control-protocol test's 8s margin) or add a bounded retry.

**Update 2026-10-07:** `6b1fe2e` widened the wait to 15s (`sigil/cli/relay-up-p2p.test.mjs:83`), but the test still times out (20s) under full-suite load via `npm run test:bounded`; it passes 4/4 standalone. Not closed.

---

## Google and X sign-in for rooms (GitHub is the only provider today)

**What:** Add Google (OpenID Connect) and X (OAuth 2.0 with PKCE) as sign-in providers beside GitHub, Google first. Order of work:

1. Shared groundwork: turn the GitHub-only spots into a provider list. `sigil/relay/v1/oauth/wiring.mjs` builds only `github` and requires its env vars; `packages/sigil-rooms-web/src/pages/startUrl.ts` pins `/v1/auth/oauth/github/start` for `LoginPage` and `InvitePage`, and `LoginPage` hard-codes the button and `provider_error` copy; `sigil/cli/oauth-commands.mjs` (`requireGitHub`, `resolveGitHubId`, `GITHUB_ISSUER`) limits `invite create` pins and `identity revoke` to GitHub; `login-tx.mjs` labels the attribute source `github`. Routes, flow store (already carries a nonce), sessions, and `oidc_identities` are provider-neutral.
2. Google: follow "Deferred: Google" in `docs/superpowers/specs/2026-10-11-sigil-rooms-third-party-login-design.md`. Export `verifyRealIdToken` with `expectedNonce` and `issuerAliases` (it checks neither today), add `target_email` for `--self`/`--human --provider google --email` pins (needs a migration relaxing migration 034's `room_invites_target_all_or_none_check`), require `email_verified`, then record the token's `sub`.
3. X: same shape as GitHub (code exchange, then `GET /2/users/me` with `users.read tweet.read`; no ID token). Subject is the numeric user id. Do not request or use `users.email`. Pins resolve a handle to its id at `invite create` time.
4. Linking: a "Connected accounts" page in rooms settings where a signed-in person adds or removes a sign-in. Adding runs the provider's normal flow with a link intent bound to the current session (flow store, alongside `state` and the PKCE verifier), so the callback attaches the new `(issuer, subject)` to the session's human and endpoint instead of logging in. Both adding and removing need a fresh re-authentication first (sign in again with a provider already linked, within a short window such as 5 minutes). Removing refuses the last active sign-in, checked in the same transaction under a lock on the human's identity rows, and revokes the sessions that came from the removed sign-in. A sign-in already linked to another person is refused, never moved. Never link or log in by matching email. Invites stay the way first contact gets in.
   - Schema: `oidc_identities` already holds several sign-ins per human (keyed by `(issuer, subject)` with `human_id`), so linking needs no new table. Likely changes: a re-authentication time on the session (a nullable `human_sessions.reauthenticated_at`, or reuse `created_at` of a fresh session), and a decision on what removal writes. `status = 'unlinked'` exists, but the login callback denies any non-active row, so re-adding a removed account later needs either deleting the row on removal or an explicit relink path. Audit events for link and unlink.
   - Routes: the list, add-start, and remove routes go on the cookie-only public listener's allowlist (`public-listener.mjs`) with the usual CSRF checks; they are not bearer routes.

**Why:** Invitees without a GitHub account cannot sign in to rooms.

**Pros:** The provider interface and callback logic were built for this, so each provider is an addition, not a rewrite. Google sign-in has no per-call cost. Self-service linking matches how most web apps handle connected accounts.

**Cons:** X needs a paid developer account (pay-per-use API credits, no free tier listed on docs.x.com as of 2026-12-11), and every X sign-in calls a billed user-lookup endpoint. Keep the existing startup refusal when a provider's issuer is in `oidc_issuer_allowlist` rather than building the spec's unproven-row cleanup, unless Google step-up login (`POST /v1/auth/login`) is needed.

**Status 2026-12-20 (#434):** Steps 1 and 2 are built: the provider list (`buildOAuthProviders` in `sigil/relay/v1/oauth/wiring.mjs`, `GET /v1/auth/providers`, one button per provider in rooms-web), and Google with nonce and issuer-alias checks and `target_email` pins (migration 049). Unproven Google rows are still handled by the startup refusal, not by cleanup. Step 4 (Connected accounts) is built too: `sigil/relay/v1/oauth/identities.mjs`, `GET /v1/auth/identities`, `POST /v1/auth/identities/remove`, and Settings "Sign-in methods"; removal deletes the identity row, so a removed account can be added again. Step 5 (passkeys) is built: `sigil/relay/v1/oauth/passkeys.mjs` (WebAuthn checks), `passkey-store.mjs`, migration 050, the passkey routes, "Sign in with a passkey" on the sign-in page and "Add a passkey" in Settings. Left: X.

**Context:** Scoped 2026-12-11. Until linking lands, a second provider for an existing person creates a second human (v1 behavior in the login design). The rooms MCP connector is moving to a standard OAuth Connect flow that reuses the relay's sign-in, so each provider added here carries over to it; the connector keeps its own service config.

**Depends on:** Shared groundwork before either provider. Google redirect URI on the public origin's hostname (confirm Google accepts it, as open item 1 did for GitHub).
