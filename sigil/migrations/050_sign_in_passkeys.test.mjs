import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

const sql = fs.readFileSync(new URL('./050_sign_in_passkeys.sql', import.meta.url), 'utf8');

test('050 lets an identity be verified by passkey and keeps the passkey issuer to passkey rows', () => {
  assert.match(sql, /CHECK \(verified_via IN \('oauth', 'passkey'\)\)/);
  assert.match(sql, /\(issuer = 'sigil:passkey'\) = \(verified_via IS NOT DISTINCT FROM 'passkey'\)/);
});

test('050 stores passkeys apart from approval credentials, tied to an identity row that removes them', () => {
  assert.match(sql, /CREATE TABLE sign_in_passkeys \(/);
  assert.doesNotMatch(sql, /human_credentials \(|INSERT INTO human_credentials|ALTER TABLE human_credentials/);
  assert.match(sql, /REFERENCES oidc_identities \(issuer, subject\) ON DELETE CASCADE/);
  assert.match(sql, /REFERENCES endpoints \(endpoint_id, owner_id\)/);
  assert.match(sql, /algorithm TEXT NOT NULL CHECK \(algorithm IN \('ES256', 'EdDSA', 'RS256'\)\)/);
});
