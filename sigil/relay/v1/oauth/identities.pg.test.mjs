// Live-Postgres pins for Connected accounts (#434 step 4): linking a second
// sign-in to the session's human, and removing one.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { provisionHumanTx } from '../provision-human.mjs';
import { PostgresRepository } from '../postgres-repository.mjs';
import { withTransaction } from '../with-transaction.mjs';
import { createInvite } from './invites.mjs';
import { completeLogin } from './login-tx.mjs';
import { linkIdentityTx, removeIdentityTx, listIdentities } from './identities.mjs';
import { assertDisposableTestDatabase } from '../../../scripts/assert-disposable-test-db.mjs';
import { applyMigrations } from '../../../scripts/apply-migrations.mjs';

const connectionString = process.env.SIGIL_TEST_DATABASE_URL;
const skip = !connectionString;
const wrapKey = crypto.randomBytes(32);
const NOW = new Date('2030-01-02T03:04:05.000Z');
const GITHUB = 'https://github.com';
const GOOGLE = 'https://accounts.google.com';
const gh = (n) => ({ issuer: GITHUB, subject: String(n), displayName: `G${n}` });
const gg = (sub) => ({ issuer: GOOGLE, subject: sub, email: `${sub}@example.com`, emailVerified: true });

async function setup(t) {
  assertDisposableTestDatabase(connectionString);
  const pool = new pg.Pool({ connectionString, max: 10 });
  t.after(() => pool.end());
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await applyMigrations(connectionString);
  const repository = new PostgresRepository({ pool });
  const operator = await withTransaction(pool, (c) => provisionHumanTx(c, { displayName: 'Operator', wrapKey, now: NOW }));
  return { pool, repository, operator };
}

// A guest who signed in once with GitHub through an open invite.
async function guest(pool, repository, operator, n) {
  const { token } = await withTransaction(pool, (c) => createInvite(c, { name: `guest${n}`, createdByHumanId: operator.human_id, ttlMs: 3600_000, now: NOW }));
  const sessionId = crypto.randomBytes(32).toString('hex');
  const result = await completeLogin({ repository, identity: gh(n), inviteToken: token, flowId: 'f', sessionId, wrapKey, now: NOW });
  assert.equal(result.outcome, 'login');
  return { humanId: result.human_id, endpointId: result.endpoint_id, sessionId };
}

const link = (pool, repository, who, identity) => withTransaction(pool, (c) => linkIdentityTx(c, { identity, humanId: who.humanId, endpointId: who.endpointId, repository, now: NOW }));
const remove = (pool, who, target, current) => withTransaction(pool, (c) => removeIdentityTx(c, { humanId: who.humanId, issuer: target.issuer, subject: target.subject, current, now: NOW }));

test('linking a Google sign-in attaches it to the same human; that Google account then logs in as them with no invite', { skip }, async (t) => {
  const { pool, repository, operator } = await setup(t);
  const ada = await guest(pool, repository, operator, 1);
  const humansBefore = (await pool.query('SELECT count(*)::int AS n FROM humans')).rows[0].n;
  assert.deepEqual(await link(pool, repository, ada, gg('g-1')), { outcome: 'linked' });
  assert.deepEqual(await link(pool, repository, ada, gg('g-1')), { outcome: 'already_linked' });
  const rows = await listIdentities(pool, { humanId: ada.humanId });
  // Both rows carry the test's fixed clock, so compare as a set.
  assert.deepEqual(rows.map((r) => `${r.issuer}|${r.subject}`).sort(), [`${GOOGLE}|g-1`, `${GITHUB}|1`].sort());
  const viaGoogle = await completeLogin({ repository, identity: gg('g-1'), flowId: 'f2', sessionId: crypto.randomBytes(32).toString('hex'), wrapKey, now: NOW });
  assert.equal(viaGoogle.outcome, 'login');
  assert.equal(viaGoogle.human_id, ada.humanId);
  assert.equal(viaGoogle.endpoint_id, ada.endpointId);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM humans')).rows[0].n, humansBefore, 'no second human');
  const audit = (await pool.query(`SELECT subject_id, actor_human_id FROM audit_events WHERE event_type = 'oidc_identity.linked'`)).rows;
  assert.deepEqual(audit, [{ subject_id: `${GOOGLE}|g-1`, actor_human_id: ada.humanId }]);
});

test('a sign-in that belongs to someone else is refused and never moved; a revoked one is not relinked', { skip }, async (t) => {
  const { pool, repository, operator } = await setup(t);
  const ada = await guest(pool, repository, operator, 1);
  const bob = await guest(pool, repository, operator, 2);
  assert.deepEqual(await link(pool, repository, ada, gh(2)), { outcome: 'link_conflict' });
  assert.equal((await pool.query('SELECT human_id FROM oidc_identities WHERE issuer = $1 AND subject = $2', [GITHUB, '2'])).rows[0].human_id, bob.humanId);
  await link(pool, repository, ada, gg('g-1'));
  await pool.query(`UPDATE oidc_identities SET status = 'revoked' WHERE issuer = $1 AND subject = 'g-1'`, [GOOGLE]);
  assert.deepEqual(await link(pool, repository, ada, gg('g-1')), { outcome: 'denied' });
});

test('removing refuses the sign-in in use and the last one; otherwise it deletes the row, ends its sessions, and the account can be added again', { skip }, async (t) => {
  const { pool, repository, operator } = await setup(t);
  const ada = await guest(pool, repository, operator, 1);
  const current = { issuer: GITHUB, subject: '1' };
  assert.equal((await remove(pool, ada, gh(1), null)).outcome, 'last_sign_in');
  await link(pool, repository, ada, gg('g-1'));
  assert.equal((await remove(pool, ada, gh(1), current)).outcome, 'current_sign_in');
  assert.equal((await remove(pool, ada, gg('nope'), current)).outcome, 'not_found');

  // A session that came from the Google sign-in.
  const googleSession = crypto.randomBytes(32).toString('hex');
  assert.equal((await completeLogin({ repository, identity: gg('g-1'), flowId: 'f3', sessionId: googleSession, wrapKey, now: NOW })).outcome, 'login');
  const removed = await remove(pool, ada, gg('g-1'), current);
  assert.equal(removed.outcome, 'removed');
  assert.equal(removed.sessions_revoked, 1);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM oidc_identities WHERE issuer = $1', [GOOGLE])).rows[0].n, 0);
  assert.notEqual((await pool.query('SELECT revoked_at FROM human_sessions WHERE session_id = $1', [googleSession])).rows[0].revoked_at, null);
  assert.equal((await pool.query('SELECT revoked_at FROM human_sessions WHERE session_id = $1', [ada.sessionId])).rows[0].revoked_at, null, 'the GitHub session stays');
  // Removed means unknown again: no login without an invite, and it can be linked again.
  assert.equal((await completeLogin({ repository, identity: gg('g-1'), flowId: 'f4', sessionId: crypto.randomBytes(32).toString('hex'), wrapKey, now: NOW })).outcome, 'invite_required');
  assert.deepEqual(await link(pool, repository, ada, gg('g-1')), { outcome: 'linked' });
  const unlinked = (await pool.query(`SELECT subject_id FROM audit_events WHERE event_type = 'oidc_identity.unlinked'`)).rows;
  assert.deepEqual(unlinked, [{ subject_id: `${GOOGLE}|g-1` }]);
});

test('two concurrent removals of a person\'s two sign-ins cannot remove both', { skip, timeout: 30_000 }, async (t) => {
  const { pool, repository, operator } = await setup(t);
  const ada = await guest(pool, repository, operator, 1);
  await link(pool, repository, ada, gg('g-1'));
  const results = await Promise.all([remove(pool, ada, gh(1), null), remove(pool, ada, gg('g-1'), null)]);
  assert.deepEqual(results.map((r) => r.outcome).sort(), ['last_sign_in', 'removed']);
  assert.equal((await listIdentities(pool, { humanId: ada.humanId })).length, 1);
});
