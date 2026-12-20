// Live-Postgres pins for passkey sign-in (#434 step 5): adding a passkey,
// signing in with it, and removing it like any other sign-in method.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { provisionHumanTx } from '../provision-human.mjs';
import { PostgresRepository } from '../postgres-repository.mjs';
import { withTransaction } from '../with-transaction.mjs';
import { createInvite } from './invites.mjs';
import { completeLogin } from './login-tx.mjs';
import { listIdentities, removeIdentityTx } from './identities.mjs';
import { PASSKEY_ISSUER, verifyAssertion, verifyRegistration } from './passkeys.mjs';
import { loadPasskey, MAX_PASSKEYS_PER_HUMAN, passkeyLoginTx, registerPasskeyTx } from './passkey-store.mjs';
import { createSoftAuthenticator } from '../../../integration/fixtures/soft-authenticator.mjs';
import { assertDisposableTestDatabase } from '../../../scripts/assert-disposable-test-db.mjs';
import { applyMigrations } from '../../../scripts/apply-migrations.mjs';

const connectionString = process.env.SIGIL_TEST_DATABASE_URL;
const skip = !connectionString;
const wrapKey = crypto.randomBytes(32);
const NOW = new Date('2030-01-02T03:04:05.000Z');
const ORIGIN = 'https://rooms.example.com';
const RP_ID = 'rooms.example.com';
const GITHUB = 'https://github.com';

async function setup(t) {
  assertDisposableTestDatabase(connectionString);
  const pool = new pg.Pool({ connectionString, max: 10 });
  t.after(() => pool.end());
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await applyMigrations(connectionString);
  const repository = new PostgresRepository({ pool });
  const operator = await withTransaction(pool, (c) => provisionHumanTx(c, { displayName: 'Operator', wrapKey, now: NOW }));
  const { token } = await withTransaction(pool, (c) => createInvite(c, { name: 'ada', createdByHumanId: operator.human_id, ttlMs: 3600_000, now: NOW }));
  const result = await completeLogin({ repository, identity: { issuer: GITHUB, subject: '1', displayName: 'Ada' }, inviteToken: token, flowId: 'f', sessionId: crypto.randomBytes(32).toString('hex'), wrapKey, now: NOW });
  assert.equal(result.outcome, 'login');
  return { pool, repository, ada: { humanId: result.human_id, endpointId: result.endpoint_id } };
}

async function addPasskey(pool, who, { alg = -7, label = null } = {}) {
  const auth = createSoftAuthenticator({ alg, rpId: RP_ID, origin: ORIGIN });
  const reg = verifyRegistration({ credential: auth.create({ challenge: 'c' }), challenge: 'c', origin: ORIGIN, rpId: RP_ID });
  const result = await withTransaction(pool, (c) => registerPasskeyTx(c, {
    humanId: who.humanId, endpointId: who.endpointId, credentialId: reg.credentialId, spki: reg.spki, algorithm: reg.algorithm, signCount: reg.signCount, label, now: NOW,
  }));
  return { auth, reg, result };
}

async function signIn(pool, repository, auth, challenge = crypto.randomBytes(16).toString('base64url')) {
  const stored = await loadPasskey(pool, auth.id);
  const { signCount } = verifyAssertion({ credential: auth.get({ challenge }), challenge, origin: ORIGIN, rpId: RP_ID, stored });
  const sessionId = crypto.randomBytes(32).toString('hex');
  const result = await withTransaction(pool, (c) => passkeyLoginTx(c, { repository, credentialId: stored.credential_id, signCount, previousSignCount: Number(stored.sign_count), sessionId, now: NOW }));
  return { result, sessionId };
}

test('a passkey added in Settings signs the same person in, and counts as one of their sign-in methods', { skip }, async (t) => {
  const { pool, repository, ada } = await setup(t);
  const { auth, result } = await addPasskey(pool, ada, { label: 'Laptop' });
  assert.deepEqual(result, { outcome: 'registered' });
  const { result: login, sessionId } = await signIn(pool, repository, auth);
  assert.equal(login.outcome, 'login');
  assert.equal(login.human_id, ada.humanId);
  assert.equal(login.endpoint_id, ada.endpointId);
  const session = (await pool.query('SELECT identity_issuer, identity_subject, authentication_method FROM human_sessions WHERE session_id = $1', [sessionId])).rows[0];
  assert.deepEqual(session, { identity_issuer: PASSKEY_ISSUER, identity_subject: auth.id, authentication_method: 'passkey' });
  assert.equal(Number((await loadPasskey(pool, auth.id)).sign_count), 1);
  const rows = await listIdentities(pool, { humanId: ada.humanId });
  assert.deepEqual(rows.map((r) => r.issuer).sort(), [GITHUB, PASSKEY_ISSUER].sort());
  assert.equal(rows.find((r) => r.issuer === PASSKEY_ISSUER).passkey_label, 'Laptop');
  // A passkey is never an approval key.
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM human_credentials WHERE human_id = $1', [ada.humanId])).rows[0].n, 0);
});

test('the same passkey cannot be added twice, and each person has a cap', { skip }, async (t) => {
  const { pool, ada } = await setup(t);
  const { auth, reg } = await addPasskey(pool, ada);
  const again = await withTransaction(pool, (c) => registerPasskeyTx(c, {
    humanId: ada.humanId, endpointId: ada.endpointId, credentialId: auth.id, spki: reg.spki, algorithm: reg.algorithm, signCount: 0, label: null, now: NOW,
  }));
  assert.deepEqual(again, { outcome: 'already_registered' });
  for (let i = 1; i < MAX_PASSKEYS_PER_HUMAN; i += 1) assert.equal((await addPasskey(pool, ada)).result.outcome, 'registered');
  assert.deepEqual((await addPasskey(pool, ada)).result, { outcome: 'limit' });
});

test('a replayed counter loses, and a suspended person cannot sign in with a passkey', { skip }, async (t) => {
  const { pool, repository, ada } = await setup(t);
  const { auth } = await addPasskey(pool, ada);
  const stored = await loadPasskey(pool, auth.id);
  // Two sign-ins that read the same counter: only one wins.
  const first = await withTransaction(pool, (c) => passkeyLoginTx(c, { repository, credentialId: auth.id, signCount: 5, previousSignCount: Number(stored.sign_count), sessionId: crypto.randomBytes(32).toString('hex'), now: NOW }));
  const second = await withTransaction(pool, (c) => passkeyLoginTx(c, { repository, credentialId: auth.id, signCount: 5, previousSignCount: Number(stored.sign_count), sessionId: crypto.randomBytes(32).toString('hex'), now: NOW }));
  assert.equal(first.outcome, 'login');
  assert.deepEqual(second, { outcome: 'denied' });
  await pool.query(`UPDATE humans SET status = 'suspended' WHERE human_id = $1`, [ada.humanId]);
  const suspended = await withTransaction(pool, (c) => passkeyLoginTx(c, { repository, credentialId: auth.id, signCount: 6, previousSignCount: 5, sessionId: crypto.randomBytes(32).toString('hex'), now: NOW }));
  assert.deepEqual(suspended, { outcome: 'denied' });
});

test('removing a passkey deletes its key and ends the sessions it opened', { skip }, async (t) => {
  const { pool, repository, ada } = await setup(t);
  const { auth } = await addPasskey(pool, ada);
  const { sessionId } = await signIn(pool, repository, auth);
  const removed = await withTransaction(pool, (c) => removeIdentityTx(c, { humanId: ada.humanId, issuer: PASSKEY_ISSUER, subject: auth.id, current: { issuer: GITHUB, subject: '1' }, now: NOW }));
  assert.equal(removed.outcome, 'removed');
  assert.equal(removed.sessions_revoked, 1);
  assert.equal(await loadPasskey(pool, auth.id), null);
  assert.equal((await pool.query('SELECT revoked_at IS NOT NULL AS revoked FROM human_sessions WHERE session_id = $1', [sessionId])).rows[0].revoked, true);
});

test('the passkey issuer is reserved for passkey rows', { skip }, async (t) => {
  const { pool, ada } = await setup(t);
  await assert.rejects(pool.query(
    `INSERT INTO oidc_identities (issuer, subject, human_id, status, created_at, verified_via, endpoint_id) VALUES ($1,'x',$2,'active',$3,'oauth',$4)`,
    [PASSKEY_ISSUER, ada.humanId, NOW.toISOString(), ada.endpointId]), /oidc_identities_passkey_issuer_check/);
  await assert.rejects(pool.query(
    `INSERT INTO oidc_identities (issuer, subject, human_id, status, created_at, verified_via, endpoint_id) VALUES ($1,'y',$2,'active',$3,'passkey',$4)`,
    [GITHUB, ada.humanId, NOW.toISOString(), ada.endpointId]), /oidc_identities_passkey_issuer_check/);
});
