// Live-Postgres pin for the per-visitor limits: the quota rows, the audit rows
// and the cleanup, through the public listener as `sigil relay up` builds it.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import pg from 'pg';
import { provisionHumanTx } from '../provision-human.mjs';
import { PostgresRepository } from '../postgres-repository.mjs';
import { runQuotaUsagePass } from '../quota-usage-sweep.mjs';
import { withTransaction } from '../with-transaction.mjs';
import { FLOW_COOKIE, SESSION_COOKIE } from './cookies.mjs';
import { createInvite } from './invites.mjs';
import { createVisitorKey } from './visitor-key.mjs';
import { buildOAuthStack } from './wiring.mjs';
import { assertDisposableTestDatabase } from '../../../scripts/assert-disposable-test-db.mjs';
import { applyMigrations } from '../../../scripts/apply-migrations.mjs';

const connectionString = process.env.SIGIL_TEST_DATABASE_URL;
const skip = !connectionString;
const O = 'https://rooms.test';
const wrapKey = crypto.randomBytes(32);
const FLOODER = '203.0.113.7';
const GUEST = '198.51.100.9';

const github = {
  issuer: 'https://github.com',
  authorizeUrl: ({ state }) => `https://github.test/authorize?state=${state}`,
  exchangeCode: async ({ code }) => ({ user: code }),
  resolveIdentity: async ({ user }) => ({ issuer: 'https://github.com', subject: user, displayName: `GH ${user}` }),
};
const cookieOf = (response, name) => [].concat(response.headers['set-cookie'] ?? []).map((cookie) => cookie.split(';')[0]).find((cookie) => cookie.startsWith(`${name}=`) && cookie !== `${name}=`) ?? null;

test('a flood from one address is refused, counted and audited while an invited guest signs in', { skip }, async (t) => {
  assertDisposableTestDatabase(connectionString);
  const pool = new pg.Pool({ connectionString, max: 10 });
  t.after(() => pool.end());
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await applyMigrations(connectionString);
  const repository = new PostgresRepository({ pool });
  const operator = await withTransaction(pool, (client) => provisionHumanTx(client, { displayName: 'Operator', wrapKey, now: new Date() }));
  const { token } = await withTransaction(pool, (client) => createInvite(client, { name: 'guest', createdByHumanId: operator.human_id, rooms: [], ttlMs: 3600_000 }));

  // The clock stands still, so the test cannot run over the end of a minute.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { listener, refusals } = buildOAuthStack({
    repository, publicOrigin: O, wrapKey, operatorHumanId: operator.human_id, trustedProxy: 'cloudflare', providers: { github },
    ticketStore: { revokeSession() {} }, stream: { closeSession() {} }, roomRouteContext: () => ({}),
  });
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  const send = (method, path, address, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: listener.address().port, method, path, headers: { origin: O, 'cf-connecting-ip': address, ...headers } }, (response) => {
      let text = ''; response.on('data', (chunk) => { text += chunk; }); response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: text }));
    });
    request.on('error', reject);
    request.end(body);
  });

  const flood = await Promise.all(Array.from({ length: 100 }, () => send('POST', '/v1/auth/oauth/github/start', FLOODER)));
  assert.equal(flood.filter((response) => response.status === 302).length, 20);
  assert.equal(flood.filter((response) => response.status === 429).length, 80);

  const started = await send('POST', '/v1/auth/oauth/github/start', GUEST, { body: `invite=${token}` });
  assert.equal(started.status, 302, started.body);
  const state = new URL(started.headers.location).searchParams.get('state');
  const signedIn = await send('GET', `/v1/auth/oauth/github/callback?state=${state}&code=888`, GUEST, { headers: { cookie: cookieOf(started, FLOW_COOKIE) } });
  assert.equal(signedIn.headers.location, '/');
  const me = await send('GET', '/v1/auth/me', GUEST, { headers: { cookie: cookieOf(signedIn, SESSION_COOKIE) } });
  assert.equal(me.status, 200);
  assert.equal(JSON.parse(me.body).is_operator, false);

  const keyOf = (address) => createVisitorKey({ trustedProxy: 'cloudflare', secret: wrapKey })({ headers: { 'cf-connecting-ip': address } });
  const counts = async () => Object.fromEntries((await pool.query(`SELECT scope_id, count FROM quota_usage WHERE scope_kind = 'oauth_start'`)).rows.map((row) => [row.scope_id, row.count]));
  const expected = { global: 21, [keyOf(FLOODER)]: 60, [keyOf(GUEST)]: 1 };
  assert.deepEqual(await counts(), expected);

  await refusals.flush();
  const { rows } = await pool.query(`SELECT subject_id, outcome, reason, payload FROM audit_events WHERE event_type = 'public_listener.refused'`);
  assert.deepEqual(rows, [{ subject_id: keyOf(FLOODER), outcome: 'rejected', reason: 'RATE_LIMITED', payload: { count: 80, since: new Date().toISOString() } }]);

  // Cleanup: a counter from two hours ago goes, the current ones stay.
  await repository.reserveRateLimit('oauth_start', 'ip:old', new Date(Date.now() - 2 * 3600_000).toISOString(), 20);
  assert.equal(await runQuotaUsagePass({ repository }), 1);
  assert.deepEqual(await counts(), expected);
});
