// Live-Postgres pin for the #434 invitee path: someone with no GitHub account
// accepts an unpinned room invite with Google. Real public listener, routes,
// Google provider and repository; only Google's token endpoint and signing key
// are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import pg from 'pg';
import { provisionHumanTx } from '../provision-human.mjs';
import { PostgresRepository } from '../postgres-repository.mjs';
import { withTransaction } from '../with-transaction.mjs';
import { createInvite } from './invites.mjs';
import { createPublicListener } from './public-listener.mjs';
import { createOAuthRoutes } from './oauth-routes.mjs';
import { createFlowStore } from './flow-store.mjs';
import { createCookieAuthenticator } from './session-auth.mjs';
import { createGoogleProvider, GOOGLE_ISSUER } from './providers/google.mjs';
import { FLOW_COOKIE, SESSION_COOKIE } from './cookies.mjs';
import { assertDisposableTestDatabase } from '../../../scripts/assert-disposable-test-db.mjs';
import { createAdminInvite } from './admin-actions.mjs';
import { applyMigrations } from '../../../scripts/apply-migrations.mjs';

const connectionString = process.env.SIGIL_TEST_DATABASE_URL;
const skip = !connectionString;
const wrapKey = crypto.randomBytes(32);
const O = 'https://sigil.test';
const CLIENT_ID = 'cid.apps.googleusercontent.com';
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...keys.publicKey.export({ format: 'jwk' }), kid: 'g1' };

function idToken({ sub, nonce }) {
  const iat = Math.floor(Date.now() / 1000);
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const data = `${part({ alg: 'RS256', kid: 'g1', typ: 'JWT' })}.${part({ iss: GOOGLE_ISSUER, sub, aud: CLIENT_ID, azp: CLIENT_ID, email: `${sub}@example.com`, email_verified: true, name: 'Guest Person', nonce, iat, exp: iat + 3600 })}`;
  return `${data}.${crypto.sign('RSA-SHA256', Buffer.from(data), keys.privateKey).toString('base64url')}`;
}

// code "<sub>.<nonce>" exchanges for an ID token carrying both.
async function fakeGoogle(t) {
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    const [sub, nonce] = new URLSearchParams(body).get('code').split('.');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ access_token: 'at', id_token: idToken({ sub, nonce }) }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  return { authorize: 'https://accounts.google.test/auth', tokenUrl: `http://127.0.0.1:${server.address().port}/token`, jwksUri: 'https://unused.test/jwks' };
}

async function setup(t) {
  assertDisposableTestDatabase(connectionString);
  const pool = new pg.Pool({ connectionString, max: 10 });
  t.after(() => pool.end());
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await applyMigrations(connectionString);
  const repository = new PostgresRepository({ pool });
  const operator = await withTransaction(pool, (c) => provisionHumanTx(c, { displayName: 'Operator', wrapKey, now: new Date() }));
  const now = new Date().toISOString();
  await pool.query(`INSERT INTO workspaces (workspace_id, name, created_by, created_at) VALUES ('ws_g', 'ws_g', $1, $2)`, [operator.human_id, now]);
  for (const room of ['room_invited', 'room_private']) {
    await pool.query(`INSERT INTO conversations (conversation_id, kind, created_by, created_at) VALUES ($1, 'room', $2, $3)`, [room, operator.human_id, now]);
    await pool.query(`INSERT INTO rooms (conversation_id, workspace_id, name, created_at) VALUES ($1, 'ws_g', $1, $2)`, [room, now]);
    await pool.query(`INSERT INTO conversation_members (conversation_id, endpoint_id, role, added_by, added_at) VALUES ($1, $2, 'owner', $3, $4)`, [room, operator.endpoint_id, operator.human_id, now]);
  }
  const provider = createGoogleProvider({ clientId: CLIENT_ID, clientSecret: 'sec', endpoints: await fakeGoogle(t), jwksCache: { getKey: async () => jwk } });
  const routes = createOAuthRoutes({
    repository, providers: { google: provider }, flowStore: createFlowStore(), publicOrigin: O, wrapKey, operatorHumanId: operator.human_id,
    readBody: async (request) => { let raw = ''; for await (const c of request) raw += c; return raw; },
  });
  const server = createPublicListener({ publicOrigin: O, authenticateCookie: createCookieAuthenticator({ repository }), ...routes, handleRoomRoute: async () => false });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const send = (method, path, { headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers, agent: false }, (res) => {
      let data = ''; res.on('data', (c) => (data += c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
  return { pool, operator, send };
}

const cookieOf = (res, name) => {
  const header = [].concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith(`${name}=`) && !/Max-Age=0/.test(c));
  return header ? header.split(';')[0].slice(name.length + 1) : null;
};

// The invite page's form post, then Google's redirect back to the callback.
async function login(ctx, { token, sub }) {
  const start = await ctx.send('POST', '/v1/auth/oauth/google/start', {
    headers: { origin: O, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(token ? { invite: token } : {}).toString(),
  });
  assert.equal(start.status, 302, start.body);
  const authorize = new URL(start.headers.location);
  assert.equal(authorize.searchParams.get('redirect_uri'), `${O}/v1/auth/oauth/google/callback`);
  const done = await ctx.send('GET', `/v1/auth/oauth/google/callback?state=${authorize.searchParams.get('state')}&code=${sub}.${authorize.searchParams.get('nonce')}`,
    { headers: { cookie: `${FLOW_COOKIE}=${cookieOf(start, FLOW_COOKIE)}` } });
  return { location: done.headers.location, session: cookieOf(done, SESSION_COOKIE) };
}
const me = async (ctx, session) => JSON.parse((await ctx.send('GET', '/v1/auth/me', { headers: { cookie: `${SESSION_COOKIE}=${session}` } })).body);

test('a guest with only a Google account accepts a room invite, lands in that room only, and returns without an invite', { skip }, async (t) => {
  const ctx = await setup(t);
  const { token } = await withTransaction(ctx.pool, (c) => createInvite(c, {
    name: 'Guest', createdByHumanId: ctx.operator.human_id, rooms: [{ roomId: 'room_invited', role: 'member' }], ttlMs: 3600_000,
  }));

  // Without the invite, a new Google account gets nothing.
  assert.deepEqual(await login(ctx, { token: null, sub: '555' }), { location: '/login?error=invite_required', session: null });

  const first = await login(ctx, { token, sub: '555' });
  assert.equal(first.location, '/');
  const guest = await me(ctx, first.session);
  assert.equal(guest.is_operator, false);
  const rooms = await ctx.pool.query(`SELECT conversation_id, role FROM conversation_members WHERE endpoint_id = $1`, [guest.endpoint_id]);
  assert.deepEqual(rooms.rows, [{ conversation_id: 'room_invited', role: 'member' }]);

  const again = await login(ctx, { token: null, sub: '555' });
  assert.equal(again.location, '/');
  assert.equal((await me(ctx, again.session)).human_id, guest.human_id);

  // The link is single use: a second Google account cannot redeem it.
  const reused = await ctx.send('POST', '/v1/auth/oauth/google/start', {
    headers: { origin: O, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ invite: token }).toString(),
  });
  assert.equal(reused.headers.location, '/login?error=invite_expired');
});

// Admin invites pin a new guest's email address. The login fixture signs each
// account in with `<sub>@example.com`.
const state = async (ctx, inviteId) => (await ctx.pool.query(
  `SELECT consumed_at, created_at, expires_at FROM room_invites WHERE invite_id = $1`, [inviteId])).rows[0];
const emailInvite = (ctx, email, name = 'Pinned') => createAdminInvite(new PostgresRepository({ pool: ctx.pool }), {
  name, rooms: [{ roomId: 'room_invited', role: 'member' }], actorHumanId: ctx.operator.human_id, email,
});

test('an email-pinned invite refuses every other account without using it up, then admits the right one', { skip }, async (t) => {
  const ctx = await setup(t);
  // A person who already has an account, from an unpinned invite.
  const open = await withTransaction(ctx.pool, (c) => createInvite(c, {
    name: 'Member', createdByHumanId: ctx.operator.human_id, ttlMs: 3600_000,
  }));
  assert.equal((await login(ctx, { token: open.token, sub: 'member' })).location, '/');

  // Stored lower case; the account's address differs only in case.
  const { invite_id, token } = await emailInvite(ctx, 'Guest@example.com'.toLowerCase());
  const row = await state(ctx, invite_id);
  assert.equal(new Date(row.expires_at) - new Date(row.created_at), 7 * 24 * 3600_000);

  for (const sub of ['stranger', 'member']) {
    assert.deepEqual(await login(ctx, { token, sub }), { location: '/login?error=denied', session: null }, sub);
    assert.equal((await state(ctx, invite_id)).consumed_at, null, sub);
  }
  assert.equal((await ctx.pool.query(`SELECT 1 FROM oidc_identities WHERE subject = 'stranger'`)).rowCount, 0);

  const first = await login(ctx, { token, sub: 'GUEST' });
  assert.equal(first.location, '/');
  assert.notEqual((await state(ctx, invite_id)).consumed_at, null);
});

test('an email-pinned invite redeems for an existing account with that address', { skip }, async (t) => {
  const ctx = await setup(t);
  const open = await withTransaction(ctx.pool, (c) => createInvite(c, {
    name: 'Member', createdByHumanId: ctx.operator.human_id, ttlMs: 3600_000,
  }));
  assert.equal((await login(ctx, { token: open.token, sub: 'member' })).location, '/');
  const { invite_id, token } = await emailInvite(ctx, 'member@example.com');
  assert.equal((await login(ctx, { token, sub: 'member' })).location, '/');
  assert.notEqual((await state(ctx, invite_id)).consumed_at, null);
  const rooms = await ctx.pool.query(
    `SELECT m.conversation_id FROM conversation_members m JOIN oidc_identities i ON i.endpoint_id = m.endpoint_id WHERE i.subject = 'member'`);
  assert.deepEqual(rooms.rows, [{ conversation_id: 'room_invited' }]);
});
