// The operator's admin reads and writes against real Postgres, through the real cookie
// stack: sessions made by the sign-in code, the wiring's operator id, and every
// query. admin-routes.test.mjs covers the refusals that need no database.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { PostgresRepository } from '../postgres-repository.mjs';
import { provisionHumanTx } from '../provision-human.mjs';
import { ADMIN_LIST_MAX, ADMIN_ROUTES } from './admin-routes.mjs';
import { hashCookie, SESSION_COOKIE } from './cookies.mjs';
import { createInvite, revokeInvite } from './invites.mjs';
import { completeLogin } from './login-tx.mjs';
import { passkeyLoginTx, registerPasskeyTx } from './passkey-store.mjs';
import { PASSKEY_ISSUER } from './passkeys.mjs';
import { buildOAuthStack } from './wiring.mjs';
import { assertDisposableTestDatabase } from '../../../scripts/assert-disposable-test-db.mjs';
import { applyMigrations } from '../../../scripts/apply-migrations.mjs';

const connectionString = process.env.SIGIL_TEST_DATABASE_URL;
const skip = !connectionString;
const wrapKey = crypto.randomBytes(32);
const GITHUB = 'https://github.com';
const MINUTE = 60_000;
const now = new Date();
const from = (ms) => new Date(now.getTime() + ms);

// What each list may show. A new admin route has to state its fields here.
const FIELDS = {
  humans: ['human_id', 'status', 'created_at', 'endpoint_id', 'display_name', 'endpoint_status'],
  identities: ['issuer', 'subject', 'human_id', 'endpoint_id', 'status', 'verified_via', 'created_at'],
  sessions: ['human_id', 'endpoint_id', 'authentication_method', 'assurance', 'identity_issuer', 'issued_at', 'last_seen_at', 'expires_at', 'revoked_at'],
  rooms: ['conversation_id', 'name', 'created_by_human_id', 'created_at', 'archived_at', 'member_count'],
  members: ['endpoint_id', 'display_name', 'kind', 'owner_human_id', 'role', 'added_at'],
  invites: ['invite_id', 'name', 'rooms', 'expires_at', 'consumed_by_human_id', 'state', 'email'],
};
const lists = ADMIN_ROUTES.filter(({ method }) => method === 'GET');
const nameOf = (path) => path.split('/').pop();
// The member list is the one that needs a parameter.
const addressOf = ({ path, query }, roomId) => (query ? `${path}?room_id=${roomId}` : path);
const ended = (session) => Boolean(session.revoked_at) || new Date(session.expires_at) <= now;

let pool; let repository; let operator; let manager;
const listeners = [];

// Exercise the browser listener with the same origin and CSRF header as rooms-web.
async function listen(operatorHumanId) {
  const { listener } = buildOAuthStack({ repository, publicOrigin: 'https://rooms.example', operatorHumanId, providers: {}, roomRouteContext: () => ({ registry: new Map(), now: new Date() }) });
  listeners.push(listener);
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  return async (path, cookie, payload, csrf = true) => {
    const headers = cookie ? { cookie } : {};
    const options = { headers };
    if (payload !== undefined) {
      options.method = 'POST';
      options.body = JSON.stringify(payload);
      headers.origin = 'https://rooms.example';
      headers['content-type'] = 'application/json';
      if (csrf) headers['x-sigil-csrf'] = '1';
    }
    const res = await fetch(`http://127.0.0.1:${listener.address().port}${path}`, options);
    return { status: res.status, body: await res.json() };
  };
}

const invite = (args) => repository.withTransaction((c) => createInvite(c, { createdByHumanId: operator.human_id, ttlMs: 60 * MINUTE, now, ...args }));

// A new human takes the invite's name as their display name.
async function signIn(subject, inviteArgs) {
  const secret = crypto.randomBytes(32).toString('base64url');
  const { token } = await invite(inviteArgs);
  const login = await completeLogin({ repository, identity: { issuer: GITHUB, subject }, inviteToken: token, flowId: `flow_${subject}`, sessionId: hashCookie(secret), wrapKey, now });
  assert.equal(login.outcome, 'login');
  return { human_id: login.human_id, endpoint_id: login.endpoint_id, cookie: `${SESSION_COOKIE}=${secret}` };
}

const addEndpoint = (id, ownerId, kind) => pool.query(
  `INSERT INTO endpoints (endpoint_id, owner_id, runtime, kind, installation_id, display_name, status, created_at) VALUES ($1, $2, 'test', $3, $1, $1, 'active', $4)`,
  [id, ownerId, kind, from(MINUTE).toISOString()]);

before(async () => {
  if (skip) return;
  assertDisposableTestDatabase(connectionString);
  await applyMigrations(connectionString, { reset: true });
  pool = new pg.Pool({ connectionString });
  repository = new PostgresRepository({ pool });

  operator = await repository.withTransaction((c) => provisionHumanTx(c, { displayName: 'Operator', wrapKey, now }));
  await repository.createRoom({ conversationId: 'room_a', workspaceId: 'ws_a', name: 'Room A', createdByHumanId: operator.human_id, ownerEndpointId: operator.endpoint_id, now });
  operator = await signIn('1', { name: 'self', target: { humanId: operator.human_id, endpointId: operator.endpoint_id, issuer: GITHUB, subject: '1' } });
  manager = await signIn('2', { name: 'manager', rooms: [{ roomId: 'room_a', role: 'room_manager' }] });

  // A second human endpoint, a human with none, and a member who left.
  await addEndpoint('ep_manager_second', manager.human_id, 'human');
  await pool.query(`INSERT INTO humans (human_id, status, created_at) VALUES ('usr_remote', 'active', $1)`, [now.toISOString()]);
  await addEndpoint('ep_agent', operator.human_id, 'agent');
  await repository.addRoomMember({ conversationId: 'room_a', endpointId: 'ep_agent', role: 'member', responseMode: 'mentions_only', addedByHumanId: operator.human_id, now });
  await repository.removeRoomMember({ conversationId: 'room_a', endpointId: 'ep_agent', now });

  await repository.withTransaction((c) => registerPasskeyTx(c, {
    humanId: manager.human_id, endpointId: manager.endpoint_id, credentialId: 'cred_manager', spki: Buffer.from('spki_manager'), algorithm: 'ES256', signCount: 0, label: 'Laptop', now }));
  // Live and older than the two ended ones below, which must still sort last.
  await repository.createHumanSession({
    sessionId: 'hash_passkey', humanId: manager.human_id, authenticationMethod: 'passkey', assurance: 'standard', deviceContext: { ua: 'device_manager' },
    issuedAt: from(-60 * MINUTE), expiresAt: from(60 * MINUTE), endpointId: manager.endpoint_id, lastSeenAt: now, identityIssuer: PASSKEY_ISSUER, identitySubject: 'cred_manager' });
  // A bearer step-up session: no endpoint, no identity.
  await repository.createHumanSession({ sessionId: 'sess_bearer', humanId: operator.human_id, authenticationMethod: 'oidc', assurance: 'standard', issuedAt: from(-50 * MINUTE), expiresAt: from(60 * MINUTE) });
  await repository.createHumanSession({ sessionId: 'sess_expired', humanId: operator.human_id, authenticationMethod: 'oidc', assurance: 'standard', issuedAt: from(-2 * MINUTE), expiresAt: from(-MINUTE) });
  await repository.createHumanSession({ sessionId: 'sess_revoked', humanId: operator.human_id, authenticationMethod: 'oidc', assurance: 'standard', issuedAt: now, expiresAt: from(60 * MINUTE) });
  await repository.revokeHumanSession('sess_revoked', { now });

  await invite({ name: 'open', rooms: [{ roomId: 'room_a', role: 'member' }] });
  await invite({ name: 'expired', ttlMs: MINUTE, now: from(-60 * MINUTE) });
  const { invite_id: inviteId } = await invite({ name: 'revoked' });
  await repository.withTransaction((c) => revokeInvite(c, { inviteId, actorHumanId: operator.human_id, now }));
});

after(async () => {
  for (const listener of listeners) listener.close();
  await pool?.end();
});

test('the operator reads every list, with the stated fields and no hash or credential id', { skip }, async () => {
  const get = await listen(operator.human_id);
  const { rows: secrets } = await pool.query(
    `SELECT token_hash AS value FROM room_invites UNION ALL SELECT session_id FROM human_sessions UNION ALL SELECT credential_id FROM sign_in_passkeys`);
  assert.equal(secrets.length, 5 + 6 + 1);
  for (const route of lists) {
    const name = nameOf(route.path);
    const { status, body } = await get(addressOf(route, 'room_a'), operator.cookie);
    assert.deepEqual([status, body.code, body.truncated], [200, 'OK', false], name);
    assert.ok(body.items.length > 0, `${name} is empty`);
    for (const item of body.items) assert.deepEqual(Object.keys(item).sort(), [...(FIELDS[name] ?? [])].sort(), name);
    const text = JSON.stringify(body);
    for (const { value } of [...secrets, { value: 'device_manager' }]) assert.ok(!text.includes(value), `${name} shows a value it must not`);
  }
});

test('each list shows what the database holds', { skip }, async () => {
  const get = await listen(operator.human_id);
  const items = async (name) => (await get(`/v1/admin/${name}`, operator.cookie)).body.items;
  const sorted = (rows) => rows.map((row) => JSON.stringify(row)).sort();

  assert.deepEqual(sorted((await items('humans')).map((h) => [h.human_id, h.status, h.display_name, h.endpoint_id, h.endpoint_status])), sorted([
    [operator.human_id, 'active', 'Operator', operator.endpoint_id, 'active'],
    [manager.human_id, 'active', 'manager', manager.endpoint_id, 'active'],
    ['usr_remote', 'active', null, null, null],
  ]));
  assert.deepEqual(sorted((await items('identities')).map((i) => [i.issuer, i.subject, i.human_id, i.verified_via, i.status])), sorted([
    [GITHUB, '1', operator.human_id, 'oauth', 'active'],
    [GITHUB, '2', manager.human_id, 'oauth', 'active'],
    [PASSKEY_ISSUER, null, manager.human_id, 'passkey', 'active'],
  ]));
  assert.deepEqual(await items('rooms'), [
    { conversation_id: 'room_a', name: 'Room A', created_by_human_id: operator.human_id, created_at: now.toISOString(), archived_at: null, member_count: 2 }]);

  const sessions = await items('sessions');
  assert.deepEqual(sessions.map(ended), [false, false, false, false, true, true]);
  assert.deepEqual(sessions.slice(2, 4).map((s) => [s.human_id, s.endpoint_id, s.authentication_method, s.identity_issuer]), [
    [operator.human_id, null, 'oidc', null],
    [manager.human_id, manager.endpoint_id, 'passkey', PASSKEY_ISSUER],
  ]);

  const invites = Object.fromEntries((await items('invites')).map((i) => [i.name, i]));
  assert.deepEqual(Object.fromEntries(Object.entries(invites).map(([name, i]) => [name, i.state])), {
    self: 'consumed', manager: 'consumed', open: 'open', expired: 'expired', revoked: 'revoked' });
  assert.equal(invites.manager.consumed_by_human_id, manager.human_id);
  assert.deepEqual(invites.open.rooms, [{ room_id: 'room_a', role: 'member' }]);
});

test('the member list shows who is in one room now, with the kind and owner that decide who may be removed', { skip }, async () => {
  const get = await listen(operator.human_id);
  const members = async (roomId) => (await get(`/v1/admin/rooms/members?room_id=${roomId}`, operator.cookie)).body.items;
  const people = [
    { endpoint_id: operator.endpoint_id, display_name: 'Operator', kind: 'human', owner_human_id: operator.human_id, role: 'owner', added_at: now.toISOString() },
    { endpoint_id: manager.endpoint_id, display_name: 'manager', kind: 'human', owner_human_id: manager.human_id, role: 'room_manager', added_at: now.toISOString() },
  ];
  const byId = (rows) => [...rows].sort((a, b) => a.endpoint_id.localeCompare(b.endpoint_id));
  // ep_agent has left the room, so only the two people are in it.
  assert.deepEqual(byId(await members('room_a')), byId(people));

  // A response mode makes an agent of any endpoint, as it does for the removal itself.
  const added = [['ep_agent', operator.human_id], ['ep_manager_second', manager.human_id]];
  for (const [endpointId] of added) await repository.addRoomMember({ conversationId: 'room_a', endpointId, role: 'member', responseMode: 'joins', addedByHumanId: operator.human_id, now: from(MINUTE) });
  assert.deepEqual((await members('room_a')).slice(2), added.map(([endpointId, ownerId]) => (
    { endpoint_id: endpointId, display_name: endpointId, kind: 'agent', owner_human_id: ownerId, role: 'member', added_at: from(MINUTE).toISOString() })));
  for (const [endpointId] of added) await repository.removeRoomMember({ conversationId: 'room_a', endpointId, now });

  assert.deepEqual(byId(await members('room_a')), byId(people));
  assert.deepEqual(await members('room_unknown'), []);
});

test('on every admin route a room manager gets 403, no cookie gets 401, and a relay without an operator refuses everyone', { skip }, async () => {
  const get = await listen(operator.human_id);
  const getWithoutOperator = await listen(undefined);
  const { rows } = await pool.query(`SELECT role FROM conversation_members WHERE endpoint_id = $1 AND removed_at IS NULL`, [manager.endpoint_id]);
  assert.deepEqual(rows, [{ role: 'room_manager' }]);
  for (const { method, path } of ADMIN_ROUTES) {
    const payload = method === 'GET' ? undefined : {};
    const answers = [await get(path, manager.cookie, payload), await get(path, undefined, payload), await getWithoutOperator(path, operator.cookie, payload)];
    assert.deepEqual(answers.map(({ status, body }) => [status, body.code]), [
      [403, 'ROUTE_NOT_AUTHORIZED'], [401, 'UNAUTHENTICATED'], [403, 'ROUTE_NOT_AUTHORIZED']], path);
  }
});

// Fill the tables after checking the exact list contents.
test('every list stops at its limit, and a cut session list keeps the live ones', { skip }, async () => {
  const bulk = (sql, ...params) => pool.query(`${sql} FROM generate_series(1, $1::int) i`, [ADMIN_LIST_MAX + 1, ...params]);
  await bulk(`INSERT INTO humans (human_id, status, created_at) SELECT 'usr_' || i, 'active', NOW()`);
  await bulk(`INSERT INTO oidc_identities (issuer, subject, human_id, status, created_at) SELECT 'https://idp.example', i::text, 'usr_' || i, 'active', NOW()`);
  await bulk(`INSERT INTO human_sessions (session_id, human_id, authentication_method, assurance, issued_at, expires_at, revoked_at)
    SELECT 'bulk_' || i, 'usr_' || i, 'oidc', 'standard', NOW(), NOW() + interval '1 hour', NOW()`);
  await bulk(`INSERT INTO conversations (conversation_id, kind, created_by, created_at) SELECT 'room_' || i, 'room', $2, NOW()`, operator.human_id);
  await bulk(`INSERT INTO rooms (conversation_id, workspace_id, name, created_at) SELECT 'room_' || i, 'ws_a', 'Room ' || i, NOW()`);
  await bulk(`INSERT INTO room_invites (invite_id, token_hash, name, created_by_human_id, created_at, expires_at)
    SELECT 'inv_' || i, 'hash_' || i, 'bulk', $2, NOW(), NOW() + interval '1 hour'`, operator.human_id);
  await bulk(`INSERT INTO endpoints (endpoint_id, owner_id, runtime, kind, installation_id, display_name, status, created_at)
    SELECT 'ep_' || i, 'usr_' || i, 'test', 'human', 'ep_' || i, 'Member ' || i, 'active', NOW()`);
  await bulk(`INSERT INTO conversation_members (conversation_id, endpoint_id, role, added_by, added_at) SELECT 'room_1', 'ep_' || i, 'member', $2, NOW()`, operator.human_id);

  const get = await listen(operator.human_id);
  for (const route of lists) {
    const { path, list } = route;
    const { body } = await get(addressOf(route, 'room_1'), operator.cookie);
    assert.deepEqual([body.items.length, body.truncated], [ADMIN_LIST_MAX, true], path);
    // The query itself is bounded, not only the answer.
    assert.equal((await list(pool, { now, limit: 3, roomId: 'room_1' })).length, 3, path);
    if (nameOf(path) === 'sessions') assert.deepEqual(body.items.slice(0, 5).map(ended), [false, false, false, false, true]);
  }
});

async function passkeyCookie(issuedAt, signCount) {
  const secret = crypto.randomBytes(32).toString('base64url');
  const login = await repository.withTransaction((c) => passkeyLoginTx(c, {
    repository, credentialId: 'cred_operator', signCount, previousSignCount: signCount - 1,
    sessionId: hashCookie(secret), now: issuedAt,
  }));
  assert.equal(login.outcome, 'login');
  return `${SESSION_COOKIE}=${secret}`;
}

test('all admin writes require CSRF and a recent passkey, even on an active session', { skip }, async () => {
  const request = await listen(operator.human_id);
  await repository.withTransaction((c) => registerPasskeyTx(c, {
    humanId: operator.human_id, endpointId: operator.endpoint_id, credentialId: 'cred_operator',
    spki: Buffer.from('spki_operator'), algorithm: 'ES256', signCount: 0, label: 'Phone', now: from(-60 * MINUTE),
  }));
  const stale = await passkeyCookie(from(-10 * MINUTE), 1);
  // Reading the list refreshes last_seen_at, but cannot refresh a passkey sign-in.
  assert.equal((await request('/v1/admin/humans', stale)).status, 200);
  const fresh = await passkeyCookie(new Date(), 2);
  const create = '/v1/admin/invites';
  const inviteBody = { name: 'Browser invite', rooms: [{ room_id: 'room_a', role: 'member' }] };
  const csrf = await request(create, fresh, inviteBody, false);
  assert.deepEqual([csrf.status, csrf.body.code], [403, 'CSRF_REJECTED']);
  for (const cookie of [operator.cookie, stale]) {
    const denied = await request(create, cookie, inviteBody);
    assert.deepEqual([denied.status, denied.body.code], [403, 'PASSKEY_REQUIRED']);
  }
  const created = await request(create, fresh, inviteBody);
  assert.deepEqual([created.status, created.body.code], [200, 'OK']);
  const { invite_id, token } = created.body;
  assert.ok(invite_id && token);
  assert.ok(!Object.hasOwn(created.body, 'token_hash'));
  const readInvite = async () => (await pool.query(
    'SELECT created_by_human_id, created_at, expires_at, revoked_at FROM room_invites WHERE invite_id = $1', [invite_id])).rows[0];
  const row = await readInvite();
  assert.equal(row.created_by_human_id, operator.human_id);
  assert.equal(Date.parse(row.expires_at) - Date.parse(row.created_at), 7 * 24 * 60 * MINUTE);

  const human = { human_id: manager.human_id };
  const actions = {
    'invites/revoke': { invite_id },
    'identities/revoke': { issuer: GITHUB, subject: '2' },
    'humans/suspend': human,
    'humans/unsuspend': human,
    'sessions/revoke': human,
    'rooms/remove-member': { room_id: 'room_a', endpoint_id: manager.endpoint_id },
  };
  for (const [action, payload] of Object.entries(actions)) {
    for (const cookie of [operator.cookie, stale]) {
      const denied = await request(`/v1/admin/${action}`, cookie, payload);
      assert.deepEqual([denied.status, denied.body.code], [403, 'PASSKEY_REQUIRED'], action);
    }
  }
  assert.equal((await readInvite()).revoked_at, null);
  const write = async (action) => {
    const result = await request(`/v1/admin/${action}`, fresh, actions[action]);
    assert.deepEqual([result.status, result.body.code], [200, 'OK'], action);
  };
  await write('invites/revoke');
  assert.ok((await readInvite()).revoked_at);
  await write('rooms/remove-member');
  const member = await pool.query("SELECT removed_at FROM conversation_members WHERE conversation_id = 'room_a' AND endpoint_id = $1", [manager.endpoint_id]);
  assert.ok(member.rows[0].removed_at);
  const left = await request('/v1/admin/rooms/members?room_id=room_a', fresh);
  assert.deepEqual(left.body.items.map((m) => m.endpoint_id), [operator.endpoint_id]);

  const sessions = async () => (await pool.query('SELECT revoked_at FROM human_sessions WHERE human_id = $1 AND revoked_at IS NULL', [manager.human_id])).rowCount;
  assert.equal(await sessions(), 2);
  await write('sessions/revoke');
  assert.equal(await sessions(), 0);
  assert.equal((await request('/v1/admin/humans', manager.cookie)).status, 401);
  await write('identities/revoke');
  const identity = await pool.query("SELECT status FROM oidc_identities WHERE issuer = $1 AND subject = '2'", [GITHUB]);
  assert.equal(identity.rows[0].status, 'revoked');

  const status = async () => (await pool.query('SELECT status FROM humans WHERE human_id = $1', [manager.human_id])).rows[0].status;
  await write('humans/suspend');
  assert.equal(await status(), 'suspended');
  await write('humans/unsuspend');
  assert.equal(await status(), 'active');
});
