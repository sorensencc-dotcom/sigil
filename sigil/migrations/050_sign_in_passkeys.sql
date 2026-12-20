-- Passkey sign-in for rooms (#434). A passkey is an identity like a Google or
-- GitHub sign-in: one oidc_identities row (issuer 'sigil:passkey', subject =
-- the credential id, verified_via 'passkey') that sessions point at, plus this
-- table for the public key and signature counter. Removing the identity row
-- removes the passkey.
--
-- Separate from human_credentials on purpose: those are approval keys, and a
-- sign-in passkey never approves anything.

ALTER TABLE oidc_identities DROP CONSTRAINT oidc_identities_verified_via_check;
ALTER TABLE oidc_identities ADD CONSTRAINT oidc_identities_verified_via_check CHECK (verified_via IN ('oauth', 'passkey'));
-- The passkey issuer is used by passkey rows and nothing else.
ALTER TABLE oidc_identities ADD CONSTRAINT oidc_identities_passkey_issuer_check CHECK (
  (issuer = 'sigil:passkey') = (verified_via IS NOT DISTINCT FROM 'passkey'));

CREATE TABLE sign_in_passkeys (
  credential_id TEXT PRIMARY KEY,
  identity_issuer TEXT NOT NULL DEFAULT 'sigil:passkey' CHECK (identity_issuer = 'sigil:passkey'),
  human_id TEXT NOT NULL REFERENCES humans (human_id),
  endpoint_id TEXT NOT NULL,
  public_key BYTEA NOT NULL,
  algorithm TEXT NOT NULL CHECK (algorithm IN ('ES256', 'EdDSA', 'RS256')),
  sign_count BIGINT NOT NULL DEFAULT 0 CHECK (sign_count >= 0),
  label TEXT CHECK (label IS NULL OR length(label) <= 60),
  created_at TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ,
  CONSTRAINT sign_in_passkeys_endpoint_owner_fk FOREIGN KEY (endpoint_id, human_id) REFERENCES endpoints (endpoint_id, owner_id),
  CONSTRAINT sign_in_passkeys_identity_fk FOREIGN KEY (identity_issuer, credential_id) REFERENCES oidc_identities (issuer, subject) ON DELETE CASCADE
);
CREATE INDEX sign_in_passkeys_human_idx ON sign_in_passkeys (human_id);
