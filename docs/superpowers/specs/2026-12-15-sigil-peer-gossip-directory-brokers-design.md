# Peer Gossip vs. Directory Brokers: Threat Model & Grounded Design

**Date:** 2026-12-15
**Status:** Proposed
**Related Specs:**
- `docs/superpowers/specs/2026-08-25-sigil-inter-relay-trust-discovery.md`
- `docs/superpowers/specs/2026-08-28-sigil-local-revocation-cache-design.md`
- `docs/superpowers/specs/2026-09-06-sigil-federation-directory-security-design.md`

---

## Context & Grounding in Current Codebase

Sigil currently discovers foreign relays via `https://<domain>/.well-known/sigil` (`sigil/relay/v1/peer-discovery.mjs` and `sigil/relay/v1/well-known-document.mjs`) and pins them in `peer_relays` (`sigil/migrations/016_peer_relays.sql`), with `trust_mode IN ('tofu', 'static')` and hard-fail key/endpoint mismatch enforcement (`sigil peer rotate <domain> --confirm`).

Three codebase realities constrain any peer-gossip or directory-broker design:

1. **`/.well-known/sigil` is an unsigned HTTP response.** `buildPeerDocument` emits `{ domain, relay: { endpoint, ws_endpoint? }, keys: [{ kid, alg: 'Ed25519', publicKey }] }` with no signature or TTL (`expires_at`). Until the discovery document itself is self-signed, neither brokers nor gossip peers can act as untrusted transports without risking in-transit key substitution.
2. **Peer-state and revocation gossip are explicitly deferred on the libp2p control channel.** `sigil/relay/v1/transport-libp2p/p2p-control-protocol.mjs` (`/sigil/control/1.0.0`) implements `ping`/`pong` heartbeats only and defers revocation gossip pending a topology/trust-model decision.
3. **Existing schema drift in `FederationDirectoryService`.** `sigil/relay/v1/federation-directory.mjs` (`redeemInvite` at L159 and `handleLinkRedemption` at L242) writes `public_key_pem` and `status = 'active'` into `peer_relays`, whereas `sigil/migrations/016_peer_relays.sql` defines `keys` (`JSONB NOT NULL`), `trust_mode`, `discovered_at`, `updated_at`, and `last_resolved_at`.

---

## Threat Model & Trade-Offs

| Security Property | Peer Gossip (Epidemic Peer-Card Sync) | Directory Brokers (Stateless Read-Only Indexers) |
| --- | --- | --- |
| **Censorship / Eclipse Resistance** | High (no single point of omission once connected), though newly booted nodes risk bootstrap eclipse | Low (a single compromised/malicious broker can selectively omit or serve stale snapshots) |
| **Revocation Convergence** | Probabilistic / eventual (seconds to minutes); vulnerable to tombstone suppression and state bloat | Deterministic within cache TTL; subject to fail-open vs. fail-closed dilemma on broker outage |
| **Query Privacy / Metadata Exposure** | High (local neighborhood only) | Low (brokers observe real-time domain lookup patterns) |
| **Sybil Blast Radius** | High without strict introducer vouching, hop caps, and per-peer sync budgets | Contained at broker ingestion boundary (opt-in allowlists, ASN quotas, DNS+TLS checks) |
| **Alignment with Sigil TOFU** | Requires a `'staged'` trust mode before active routing | Natural fit for initial `/.well-known/sigil` bootstrap |

### Recommended Hybrid Posture

1. **Multi-Source Quorum for Initial Resolution:** Query 2+ independent sources (e.g., direct `/.well-known/sigil` fetch plus directory broker attestation) on first contact, requiring matching self-signed documents before promoting a peer from `'staged'` to `'tofu'`.
2. **Authenticated Gossip Strictly for Revocation Tombstones:** Restrict peer-to-peer gossip on `/sigil/control/1.0.0` to signed `key_revocation` tombstones among already-pinned `'tofu'`/`'static'` `peer_relays`. This avoids Sybil card flooding while ensuring compromised keys are quarantined even if a broker is unreachable.

---

## Implementation Sequence (Ordered by Dependency)

### 1. Fix Existing `federation-directory.mjs` Schema Drift (Immediate Bug)
- **Targets:** `sigil/relay/v1/federation-directory.mjs` (`L159`, `L242`), `sigil/relay/v1/federation-directory.test.mjs`.
- **Change:** Align both `INSERT INTO peer_relays` statements with `016_peer_relays.sql` (`domain`, `relay_url`, `ws_url`, `keys`, `trust_mode`, `discovered_at`, `updated_at`, `last_resolved_at`)—converting `issuer_public_key_pem` / `redeemer_public_key_pem` to the `{ kid, alg: 'Ed25519', publicKey }` SPKI base64url array format. Keep the writes inside the existing `this.db.withTransaction(async (tx) => ...)` block (or pass `tx` if delegating to a repository helper) so invite/link redemption remains atomic.

### 2. Add Self-Signing, TTL, and `recovery_keys` to `/.well-known/sigil` (Foundation)
- **Targets:** `sigil/relay/v1/well-known-document.mjs` (`buildPeerDocument`), `sigil/relay/v1/peer-discovery.mjs` (`validatePeerDocument`, `resolvePeer`).
- **Change:** Extend the discovery document to `{ domain, relay, keys, recovery_keys?, issued_at, expires_at, signing_kid, sig }`:
  - **`signing_kid`:** Explicitly identifies which `kid` in `keys[]` produced `sig` (required when a relay publishes both outgoing and incoming keys during rotation).
  - **Canonical serialization:** Compute `sig` over RFC 8785 (JCS) canonical JSON (`sigil/relay/v1/jcs.mjs`) of all fields excluding `sig`, encoded as base64url raw Ed25519 signature bytes.
  - **Clock skew tolerance:** Allow `±300s` on `issued_at` when validating `issued_at` / `expires_at` windows.
  - **Migration compatibility:** Continue accepting unsigned documents under direct `trust_mode = 'tofu'` during migration, while requiring valid self-signatures for any broker-ingested or gossip-relayed peer record.

### 3. Add Tombstone & Staged Trust Support to `peer_relays`
- **Targets:** New migration (`sigil/migrations/045_peer_tombstones_and_staging.sql`), `sigil/relay/v1/postgres-repository.mjs` (`L2092-L2161`), `sigil/cli/memory-repository.mjs` (`L1206-L1217`).
- **Change:**
  - Expand `peer_relays.trust_mode` check constraint to `('tofu', 'static', 'staged')` so multi-source discovery can stage unconfirmed peers without routing envelopes.
  - Add a dedicated companion table `peer_key_tombstones (kid TEXT PRIMARY KEY, domain TEXT NOT NULL, public_key TEXT NOT NULL, revoked_at TIMESTAMPTZ NOT NULL, revoked_by_kid TEXT NOT NULL, revocation_sig TEXT NOT NULL)` rather than scalar columns on `peer_relays`, supporting partial key revocation (revoking an older `kid` while keeping a newer `kid` active) and sequential revocations with `O(1)` lookup in `upsertPeer` / `upsertPeerWithAudit` to permanently reject re-pinning revoked `kid`s or SPKI `publicKey`s.

### 4. Wire Authenticated Revocation Tombstones onto `p2p-control-protocol.mjs`
- **Target:** `sigil/relay/v1/transport-libp2p/p2p-control-protocol.mjs`.
- **Change:** Add a `revoke_key` control frame alongside `ping`/`pong`:
  - Enforce the `4 KB` (`MAX_FRAME_SIZE = 4096`) frame cap and per-peer rate limits.
  - Accept a signed tombstone (signed by either the compromised `kid` or a pre-pinned `recovery_keys` entry in `peer_relays`), verify the signature against the pinned record, and check `peer_key_tombstones` for idempotency—rejecting/ignoring duplicate `kid`s before persisting or re-gossiping to prevent amplification loops.
  - Persist new tombstones and gossip only to already-pinned `'tofu'`/`'static'` peers.
