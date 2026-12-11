import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

const sql = fs.readFileSync(new URL('./047_connector_oauth.sql', import.meta.url), 'utf8');

test('047 creates the connector OAuth client, grant, code and token tables', () => {
  for (const table of ['connector_oauth_clients', 'connector_oauth_grants', 'connector_oauth_codes', 'connector_oauth_tokens']) {
    assert.match(sql, new RegExp(`CREATE TABLE ${table} \\(`));
  }
});

test('047 binds clients and grants to an endpoint and grants to a human', () => {
  assert.match(sql, /connector_oauth_clients \([\s\S]*?endpoint_id TEXT NOT NULL REFERENCES endpoints \(endpoint_id\)/);
  assert.match(sql, /connector_oauth_grants \([\s\S]*?human_id TEXT NOT NULL REFERENCES humans \(human_id\)/);
});

test('047 stores codes and tokens only as SHA-256 hex hashes', () => {
  assert.match(sql, /code_hash TEXT PRIMARY KEY CHECK \(code_hash ~ '\^\[0-9a-f\]\{64\}\$'\)/);
  assert.match(sql, /token_hash TEXT PRIMARY KEY CHECK \(token_hash ~ '\^\[0-9a-f\]\{64\}\$'\)/);
  assert.match(sql, /kind TEXT NOT NULL CHECK \(kind IN \('access', 'refresh'\)\)/);
});

test('047 keeps every earlier quota scope kind and adds the connector OAuth ones', () => {
  const kinds = /quota_usage_scope_kind_check CHECK \(scope_kind IN \(([\s\S]*?)\)\);/.exec(sql)?.[1] ?? '';
  for (const kind of ['endpoint', 'owner', 'conversation', 'directory_invite_create', 'directory_invite_redeem', 'directory_match_create', 'directory_match_attempt',
    'federation_origin', 'federation_directory_invite_create', 'federation_directory_redeem', 'federation_directory_redemption_inbound',
    'invite', 'oauth_provider_subject', 'oauth_start', 'floor_warden_reply', 'connector_oauth_register', 'connector_oauth_token']) {
    assert.ok(kinds.includes(`'${kind}'`), `missing scope kind ${kind}`);
  }
});
