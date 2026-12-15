-- sigil/migrations/048_peer_tombstones_and_staging.sql
-- Adds 'staged' trust_mode to peer_relays for multi-source discovery and a
-- dedicated peer_key_tombstones table for partial and sequential key revocations.

ALTER TABLE peer_relays
  DROP CONSTRAINT IF EXISTS peer_relays_trust_mode_check;

ALTER TABLE peer_relays
  ADD CONSTRAINT peer_relays_trust_mode_check
  CHECK (trust_mode IN ('tofu', 'static', 'staged'));

CREATE TABLE IF NOT EXISTS peer_key_tombstones (
  kid             TEXT PRIMARY KEY,
  domain          TEXT NOT NULL,
  public_key      TEXT NOT NULL,
  revoked_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_by_kid  TEXT NOT NULL,
  revocation_sig  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS peer_key_tombstones_public_key_idx
  ON peer_key_tombstones (public_key);

CREATE INDEX IF NOT EXISTS peer_key_tombstones_domain_idx
  ON peer_key_tombstones (domain);
