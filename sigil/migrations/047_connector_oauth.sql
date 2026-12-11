-- Connector OAuth (Phase 8 of docs/superpowers/specs/2026-10-02-sigil-rooms-design.md).
-- The relay is the OAuth 2.1 authorization server for remote MCP connectors
-- such as the Claude rooms connector. A connector runs as its own agent
-- endpoint. A client (for example Claude) registers itself through that
-- connector, a signed-in human approves it on the consent page, and the
-- relay issues short-lived access tokens and rotating refresh tokens for
-- that connector only. Codes and tokens are stored as SHA-256 hashes.
CREATE TABLE connector_oauth_clients (
  client_id TEXT PRIMARY KEY,
  endpoint_id TEXT NOT NULL REFERENCES endpoints (endpoint_id),
  client_name TEXT NOT NULL CHECK (char_length(client_name) BETWEEN 1 AND 100),
  redirect_uris TEXT[] NOT NULL CHECK (cardinality(redirect_uris) BETWEEN 1 AND 5),
  created_at TIMESTAMPTZ NOT NULL,
  CHECK (client_id ~ '^coc_[0-9a-f]{32}$')
);
CREATE INDEX connector_oauth_clients_endpoint_idx ON connector_oauth_clients (endpoint_id, created_at);

CREATE TABLE connector_oauth_grants (
  grant_id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES connector_oauth_clients (client_id) ON DELETE CASCADE,
  endpoint_id TEXT NOT NULL REFERENCES endpoints (endpoint_id),
  human_id TEXT NOT NULL REFERENCES humans (human_id),
  scope TEXT NOT NULL,
  resource TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revoked_reason TEXT,
  CHECK (grant_id ~ '^cog_[0-9a-f]{32}$')
);
CREATE INDEX connector_oauth_grants_endpoint_idx ON connector_oauth_grants (endpoint_id) WHERE revoked_at IS NULL;

CREATE TABLE connector_oauth_codes (
  code_hash TEXT PRIMARY KEY CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  grant_id TEXT NOT NULL REFERENCES connector_oauth_grants (grant_id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ
);

CREATE TABLE connector_oauth_tokens (
  token_hash TEXT PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  grant_id TEXT NOT NULL REFERENCES connector_oauth_grants (grant_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  rotated_at TIMESTAMPTZ
);
CREATE INDEX connector_oauth_tokens_grant_idx ON connector_oauth_tokens (grant_id);

-- Rate limits for client registration and token requests, per connector endpoint.
ALTER TABLE quota_usage DROP CONSTRAINT quota_usage_scope_kind_check;
ALTER TABLE quota_usage ADD CONSTRAINT quota_usage_scope_kind_check CHECK (scope_kind IN (
  'endpoint', 'owner', 'conversation',
  'directory_invite_create', 'directory_invite_redeem', 'directory_match_create', 'directory_match_attempt',
  'federation_origin', 'federation_directory_invite_create', 'federation_directory_redeem',
  'federation_directory_redemption_inbound',
  'invite', 'oauth_provider_subject', 'oauth_start', 'floor_warden_reply',
  'connector_oauth_register', 'connector_oauth_token'));
