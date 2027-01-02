// Board rules against real Postgres, through the relay server (humans) and the
// reply ingress (agents). Nothing leaves this process: the agent wake dispatcher
// is a recorder, and human wakes only reach room_invocations in the test database.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import pg from 'pg';
import { PostgresRepository } from './postgres-repository.mjs';
import { createRelayServer } from './http-server.mjs';
import { createReplyIngress } from './reply-ingress.mjs';
import { createBoardIngressGate, handleBoardRoute, AGENT_WAKE_LIMIT, BOARD_CALLS_PER_MINUTE } from './boards.mjs';
import { boardStore } from './board-store.mjs';
import { createReplyTokenMatcher, generateReplyToken } from './reply-token.mjs';
import { createAccessMatcher, createAccessVerifier, createIngressMatcher } from './access-identity.mjs';
import { createJwksCache } from './oidc-client.mjs';
import { createRoomHumanSigner } from './room-human-signer.mjs';
import { buildOAuthStack } from './oauth/wiring.mjs';
import { hashCookie, SESSION_COOKIE } from './oauth/cookies.mjs';
import { createIdentity } from '../../cli/identity.mjs';
import { assertDisposableTestDatabase } from '../../scripts/assert-disposable-test-db.mjs';
import { applyMigrations } from '../../scripts/apply-migrations.mjs';

const connectionString = process.env.SIGIL_TEST_DATABASE_URL;
const skip = !connectionString;
const OP = 'usr_op';
const ROOM = 'room_boards';
const PR = 'https://git.example/acme/app/pull/7';
const GLOBAL = `fwr_${crypto.randomBytes(32).toString('base64url')}`;
// Who the relay's authenticator says is calling. `session_id` is what the
// cookie listener adds; an endpoint token never carries one.
const PRINCIPALS = {
  op: { endpoint_id: 'ep_op', owner_id: OP, human_id: OP, session_id: 'sess_1' },
  opToken: { endpoint_id: 'ep_op', owner_id: OP, human_id: OP },
  guest: { endpoint_id: 'ep_guest', owner_id: 'usr_guest', human_id: 'usr_guest', session_id: 'sess_2' },
  guest2: { endpoint_id: 'ep_guest2', owner_id: 'usr_guest', human_id: 'usr_guest', session_id: 'sess_4' },
  // The operator's own agent, with the operator's human id and even a session.
  opAgent: { endpoint_id: 'ep_a', owner_id: OP, human_id: OP, session_id: 'sess_3' },
};
let clock = new Date();
let humanSigner; let pool; let repository; let relay; let ingress; let relayUrl; let ingressUrl;
// Cloudflare Access: a team signing key, and service-token client IDs for bots a and out.
const ACCESS_TEAM = 'https://acme.cloudflareaccess.com';
const ACCESS_AUD = 'f'.repeat(64);
const accessKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const ACCESS_CLIENTS = { a: 'client-a.access', out: 'client-out.access' };
const b64json = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
function accessAssertion(who, claims = {}, key = accessKey.privateKey) {
  const head = b64json({ alg: 'RS256', kid: 'k1' });
  const nowSeconds = Math.floor(clock.getTime() / 1000);
  const body = b64json({ type: 'app', aud: [ACCESS_AUD], iss: ACCESS_TEAM, exp: nowSeconds + 600, iat: nowSeconds, sub: '', common_name: ACCESS_CLIENTS[who] ?? who, ...claims });
  return `${head}.${body}.${crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url')}`;
}
const tokens = { global: GLOBAL };
const dispatched = [];

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));

before(async () => {
  if (skip) return;
  assertDisposableTestDatabase(connectionString);
  await applyMigrations(connectionString, { reset: true });
  pool = new pg.Pool({ connectionString });
  repository = new PostgresRepository({ pool });
  for (const id of [OP, 'usr_guest']) await pool.query(`INSERT INTO humans (human_id, status, created_at) VALUES ($1, 'active', NOW())`, [id]);
  const identity = createIdentity({ ownerId: OP, endpointId: 'ep_op', kind: 'human' });
  for (const [id, owner, kind] of [['ep_op', OP, 'human'], ['ep_guest', 'usr_guest', 'human'], ['ep_guest2', 'usr_guest', 'human'], ['ep_a', OP, 'agent'], ['ep_b', OP, 'agent'], ['ep_out', OP, 'agent']]) {
    await pool.query(`INSERT INTO endpoints (endpoint_id, owner_id, runtime, kind, installation_id, display_name, status, created_at) VALUES ($1, $2, 'web', $3, $1, $1, 'active', NOW())`, [id, owner, kind]);
    const key = id === 'ep_op' ? identity : createIdentity({ ownerId: owner, endpointId: id, kind });
    await pool.query(`INSERT INTO endpoint_keys (key_id, endpoint_id, algorithm, public_key, status, valid_from) VALUES ($1, $2, 'Ed25519', $3, 'active', NOW())`,
      [key.key_id, id, crypto.createPublicKey(key.public_key_pem).export({ type: 'spki', format: 'der' })]);
  }
  await repository.createRoom({ conversationId: ROOM, workspaceId: `ws_${OP}`, name: 'boards', createdByHumanId: OP, ownerEndpointId: 'ep_op', now: clock });
  await repository.addRoomMember({ conversationId: ROOM, endpointId: 'ep_a', role: 'member', responseMode: 'mentions_only', addedByHumanId: OP, now: clock });
  for (const name of ['a', 'b', 'out']) {
    await repository.insertFloorWardenBot({ bot_id: name, endpoint_id: `ep_${name}`, display_name: name, status: 'active', created_at: clock });
    const issued = generateReplyToken();
    await repository.insertReplyToken({ tokenId: issued.tokenId, botId: name, tokenSha256: issued.sha256, status: 'active', createdAt: clock, expiresAt: null });
    tokens[name] = issued.token;
  }
  humanSigner = createRoomHumanSigner({ identity, repository });
  const quiet = { info() {}, warn() {}, error() {} };
  relay = createRelayServer({
    registry: new Map(), repository, humanSigner, now: () => clock, logger: quiet,
    authenticate: async (request) => PRINCIPALS[request.headers.authorization?.slice(7)] ?? null,
  });
  relayUrl = await listen(relay);
  const dispatchWake = async ({ wake, roomId }) => { dispatched.push({ target: wake.target_endpoint_id, roomId }); return { status: 'sent', messageId: 'msg_fake' }; };
  ingress = createReplyIngress({
    gate: async () => { throw new Error('a board call reached the reply gate'); }, repository, now: () => clock, logger: quiet, ratePerMinute: 10_000,
    match: createIngressMatcher({
      replyToken: createReplyTokenMatcher({ repository, now: () => clock, allowGlobal: true, globalTokens: { matches: (bearer) => bearer === GLOBAL } }),
      access: createAccessMatcher({
        bots: new Map(Object.entries(ACCESS_CLIENTS).map(([bot, client]) => [client, bot])),
        verify: createAccessVerifier({
          teamDomain: ACCESS_TEAM, audience: ACCESS_AUD, now: () => clock,
          jwksCache: createJwksCache({ fetchImpl: async () => ({ ok: true, json: async () => ({ keys: [{ ...accessKey.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] }) }) }),
        }),
      }),
    }),
    boardGate: createBoardIngressGate({ repository, logger: quiet, dispatchWake }),
  }).server;
  ingressUrl = await listen(ingress);
});
after(async () => {
  relay?.close(); ingress?.close();
  await pool?.end();
});
// A new rate-limit minute for each test.
beforeEach(() => { clock = new Date(clock.getTime() + 60_000); dispatched.length = 0; });

function directBoard(method, path, body, dispatchWake, { logger, repository: repo = repository } = {}) {
  const parsedUrl = new URL(`http://127.0.0.1/v1/boards${path}`);
  let status = 0;
  let raw = '';
  const response = {
    headersSent: false,
    writeHead(code) { status = code; this.headersSent = true; },
    end(payload = '') { raw = payload; },
  };
  return handleBoardRoute({
    request: { method }, response, parsedUrl, principal: PRINCIPALS.op, repository: repo,
    requestId: `req_${key()}`, now: clock, humanSigner, dispatchWake,
    readBody: async () => (body === undefined ? '' : JSON.stringify(body)),
    logger: logger ?? { info() {}, warn() {}, error() {} },
  }).then(() => ({ status, body: raw ? JSON.parse(raw) : {} }));
}

async function call(who, method, path, body) {
  const agent = tokens[who] !== undefined;
  const res = await fetch(`${agent ? ingressUrl : relayUrl}/v1/boards${path}`, {
    method, headers: { authorization: `Bearer ${agent ? tokens[who] : who}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
const code = ({ status, body }) => [status, body.code];
let serial = 0;
const key = () => `k${serial += 1}`;

async function board({ members = [['ep_a', false], ['ep_b', false]], room = ROOM } = {}) {
  const made = await call('op', 'POST', '', { name: `Board ${key()}`, ...(room ? { room_id: room } : {}) });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const path = `/${made.body.board.board_id}`;
  for (const [endpointId, mayWake] of members) assert.equal((await call('op', 'POST', `${path}/members`, { endpoint_id: endpointId, may_wake: mayWake })).status, 200);
  return path;
}
async function card(path, fields = {}, who = 'a') {
  const made = await call(who, 'POST', `${path}/cards`, { title: 'Card', idempotency_key: key(), ...fields });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return { path: `${path}/cards/${made.body.card.card_id}`, ...made.body };
}
const OPTIONS = [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }];

test('an agent sees only boards it belongs to, and a foreign board looks missing', { skip }, async () => {
  const mine = await board();
  const other = await board({ members: [['ep_out', false]] });
  const theirs = await card(other, {}, 'out');
  const listed = (await call('a', 'GET', '')).body.items.map((item) => `/${item.board_id}`);
  assert.ok(listed.includes(mine) && !listed.includes(other));
  const answer = async (path, method = 'GET', body) => { const { request_id: _id, ...rest } = (await call('a', method, path, body)).body; return rest; };
  const missing = `/board_${'0'.repeat(32)}`;
  assert.equal((await answer(other)).code, 'BOARD_NOT_FOUND');
  for (const [suffix, method, body] of [['', 'GET'], ['/cards', 'GET'], ['/cards', 'POST', { title: 'x', idempotency_key: 'x' }]]) {
    assert.deepEqual(await answer(other + suffix, method, body), await answer(missing + suffix, method, body));
  }
  assert.deepEqual(await answer(theirs.path), await answer(theirs.path.replace(other, missing)));
  // A card id from another board does not open through a board the agent is on.
  assert.deepEqual(code(await call('a', 'GET', theirs.path.replace(other, mine))), [404, 'CARD_NOT_FOUND']);
  assert.deepEqual(code(await call('guest', 'GET', mine)), [404, 'BOARD_NOT_FOUND']);
  assert.deepEqual(code(await call('global', 'GET', '')), [401, 'UNAUTHENTICATED']);
});

test('removing a member ends access, and only the owner manages members', { skip }, async () => {
  const path = await board({ members: [['ep_a', false], ['ep_guest', false]] });
  for (const who of ['guest', 'opAgent']) assert.equal((await call(who, 'POST', `${path}/members`, { endpoint_id: 'ep_out' })).status, 403, who);
  assert.deepEqual(code(await call('op', 'POST', `${path}/members/ep_op/remove`, {})), [403, 'ROUTE_NOT_AUTHORIZED']);
  assert.equal((await call('a', 'GET', path)).status, 200);
  assert.equal((await call('op', 'POST', `${path}/members/ep_a/remove`, {})).status, 200);
  assert.deepEqual(code(await call('a', 'GET', path)), [404, 'BOARD_NOT_FOUND']);
  assert.deepEqual(code(await call('op', 'POST', `${path}/members/ep_a/remove`, {})), [404, 'BOARD_MEMBER_NOT_FOUND']);
});

test('only the operator creates boards, and a name is used once', { skip }, async () => {
  assert.deepEqual(code(await call('opAgent', 'POST', '', { name: 'x' })), [403, 'HUMAN_CONTEXT_REQUIRED']);
  assert.deepEqual(code(await call('guest', 'POST', '', { name: 'x' })), [403, 'ROUTE_NOT_AUTHORIZED']);
  assert.deepEqual(code(await call('op', 'POST', '', { name: 'x', room_id: 'room_missing' })), [404, 'ROOM_NOT_FOUND']);
  assert.equal((await call('op', 'POST', '', { name: 'Once' })).status, 201);
  assert.deepEqual(code(await call('op', 'POST', '', { name: 'once' })), [409, 'BOARD_NAME_TAKEN']);
});

test('creating a card twice with one key makes one card, also when the calls race', { skip }, async () => {
  const path = await board();
  const body = { title: 'Same', idempotency_key: 'race' };
  const answers = await Promise.all(Array.from({ length: 5 }, () => call('a', 'POST', `${path}/cards`, body)));
  assert.deepEqual(answers.map((res) => res.status).sort(), [200, 200, 200, 200, 201]);
  assert.equal(new Set(answers.map((res) => res.body.card.card_id)).size, 1);
  // The key belongs to its creator.
  assert.equal((await call('b', 'POST', `${path}/cards`, body)).status, 201);
  assert.equal((await call('a', 'GET', `${path}/cards`)).body.items.length, 2);
  assert.deepEqual(code(await call('a', 'POST', `${path}/cards`, { title: 'No key' })), [400, 'INVALID_REQUEST']);
});

test('a stale or missing version changes nothing, and racing moves have one winner', { skip }, async () => {
  const c = await card(await board());
  assert.deepEqual(code(await call('a', 'POST', `${c.path}/move`, { state: 'blocked' })), [400, 'INVALID_REQUEST']);
  const raced = await Promise.all(['a', 'b'].map((who) => call(who, 'POST', `${c.path}/move`, { state: 'in_progress', version: 1 })));
  assert.deepEqual(raced.map((res) => res.status).sort(), [200, 409]);
  assert.equal(raced.find((res) => res.status === 409).body.code, 'VERSION_CONFLICT');
  for (const [route, body] of [['move', { state: 'blocked' }], ['update', { title: 'Late' }], ['decision', { question: 'q', options: OPTIONS }]]) {
    assert.deepEqual(code(await call('b', 'POST', `${c.path}/${route}`, { ...body, version: 1 })), [409, 'VERSION_CONFLICT'], route);
  }
  // A comment does not make a pending move stale.
  assert.equal((await call('b', 'POST', `${c.path}/comments`, { body: 'hi' })).status, 201);
  assert.equal((await call('a', 'POST', `${c.path}/move`, { state: 'blocked', version: 2 })).body.card.version, 3);
});

test('only the signed-in board owner can pick, and the pick freezes the options', { skip }, async () => {
  const path = await board({ members: [['ep_a', true], ['ep_guest', false]] });
  const c = await card(path, { card_type: 'decision', decision: { question: 'Ship?', options: OPTIONS } });
  const pick = { option_id: 'yes', version: 1 };
  assert.deepEqual(code(await call('a', 'POST', `${c.path}/decision/pick`, pick)), [404, 'NOT_FOUND']);
  assert.deepEqual(code(await call('opAgent', 'POST', `${c.path}/decision/pick`, pick)), [403, 'HUMAN_CONTEXT_REQUIRED']);
  assert.deepEqual(code(await call('guest', 'POST', `${c.path}/decision/pick`, pick)), [403, 'ROUTE_NOT_AUTHORIZED']);
  assert.deepEqual(code(await call('opToken', 'POST', `${c.path}/decision/pick`, pick)), [403, 'HUMAN_CONTEXT_REQUIRED']);
  // No other write can carry the field.
  for (const field of ['decision_pick', 'decided_by_human_id', 'decided_at']) {
    for (const [route, extra] of [['update', {}], ['move', { state: 'blocked' }], ['decision', { question: 'q', options: OPTIONS }]]) {
      assert.deepEqual(code(await call('a', 'POST', `${c.path}/${route}`, { ...extra, version: 1, [field]: 'yes' })), [400, 'INVALID_REQUEST'], `${route} ${field}`);
    }
    assert.deepEqual(code(await call('a', 'POST', `${path}/cards`, { title: 't', idempotency_key: key(), [field]: 'yes' })), [400, 'INVALID_REQUEST']);
  }
  assert.equal((await call('a', 'GET', c.path)).body.card.decision_pick, null);
  assert.deepEqual(code(await call('op', 'POST', `${c.path}/decision/pick`, { option_id: 'maybe', version: 1 })), [400, 'INVALID_REQUEST']);
  const picked = await call('op', 'POST', `${c.path}/decision/pick`, pick);
  assert.deepEqual([picked.status, picked.body.card.decision_pick, picked.body.card.decided_by_human_id, picked.body.card.decided_at, picked.body.card.state], [200, 'yes', OP, clock.toISOString(), 'inbox']);
  assert.deepEqual(code(await call('a', 'POST', `${c.path}/decision`, { question: 'Other?', options: OPTIONS, version: 2 })), [409, 'DECISION_LOCKED']);
});

test('Done needs evidence that fits the card type', { skip }, async () => {
  const path = await board();
  const move = (c, version, evidence) => call('a', 'POST', `${c.path}/move`, { state: 'done', version, ...(evidence ? { evidence: { url: evidence } } : {}) });
  const refused = [409, 'EVIDENCE_REQUIRED'];

  const task = await card(path);
  assert.deepEqual(code(await move(task, 1)), refused);
  assert.deepEqual(code(await move(task, 1, 'javascript:alert(1)')), [400, 'INVALID_REQUEST']);
  assert.equal((await move(task, 1, 'https://proof.example/1')).body.card.state, 'done');
  assert.deepEqual(code(await call('a', 'POST', `${task.path}/update`, { evidence: null, version: 2 })), refused);
  assert.deepEqual(code(await call('a', 'POST', `${path}/cards`, { title: 't', idempotency_key: key(), state: 'done' })), refused);

  const codeCard = await card(path, { card_type: 'code' });
  assert.deepEqual(code(await move(codeCard, 1, 'https://proof.example/1')), refused);
  assert.equal((await move(codeCard, 1, PR)).status, 200);

  const decision = await card(path, { card_type: 'decision', decision: { question: 'Ship?', options: OPTIONS } });
  assert.deepEqual(code(await move(decision, 1, 'https://proof.example/1')), refused);
  assert.equal((await call('op', 'POST', `${decision.path}/decision/pick`, { option_id: 'no', version: 1 })).status, 200);
  assert.equal((await move(decision, 2, 'https://proof.example/1')).status, 200);

  await assert.rejects(pool.query(`UPDATE board_cards SET evidence_url = NULL WHERE card_id = $1`, [task.card.card_id]), { constraint: 'board_cards_done_needs_evidence' });
});

test('an agent cannot relabel a card, or leave a question open, to get past the Done rule', { skip }, async () => {
  const path = await board();
  const done = (c, version, url) => call('a', 'POST', `${c.path}/move`, { state: 'done', version, evidence: { url } });
  const decision = { question: 'Ship?', options: OPTIONS };
  for (const fields of [{ card_type: 'decision', decision }, { card_type: 'code' }]) {
    const c = await card(path, fields);
    assert.deepEqual(code(await call('a', 'POST', `${c.path}/update`, { card_type: 'task', version: 1 })), [403, 'HUMAN_CONTEXT_REQUIRED']);
    assert.deepEqual(code(await done(c, 1, 'https://proof.example/1')), [409, 'EVIDENCE_REQUIRED']);
  }
  const task = await card(path, { decision });
  assert.deepEqual(code(await done(task, 1, PR)), [409, 'EVIDENCE_REQUIRED']);
  assert.deepEqual(code(await call('a', 'POST', `${path}/cards`, { title: 't', idempotency_key: key(), state: 'done', evidence: { url: PR }, decision })), [409, 'EVIDENCE_REQUIRED']);
  // Adding a question to a finished card is refused for the same reason.
  const finished = await card(path, { state: 'done', evidence: { url: PR } });
  assert.deepEqual(code(await call('a', 'POST', `${finished.path}/decision`, { ...decision, version: 1 })), [409, 'EVIDENCE_REQUIRED']);
  // The owner's endpoint token is readable by a local agent, so it cannot relabel either.
  assert.deepEqual(code(await call('opToken', 'POST', `${task.path}/update`, { card_type: 'code', version: 1 })), [403, 'HUMAN_CONTEXT_REQUIRED']);
  assert.equal((await call('op', 'POST', `${task.path}/update`, { card_type: 'code', version: 1 })).body.card.card_type, 'code');
});

test('a pick works through the real cookie stack, and needs its session and CSRF header', { skip }, async (t) => {
  const origin = 'https://rooms.example';
  const { listener } = buildOAuthStack({ repository, publicOrigin: origin, operatorHumanId: OP, providers: {}, roomRouteContext: () => ({ registry: new Map(), humanSigner, now: clock }) });
  const base = await listen(listener);
  t.after(() => listener.close());
  await pool.query(`INSERT INTO oidc_identities (issuer, subject, human_id, status, created_at) VALUES ('https://idp.example', 'op', $1, 'active', NOW())`, [OP]);
  const secret = crypto.randomBytes(32).toString('base64url');
  await pool.query(`INSERT INTO human_sessions (session_id, human_id, endpoint_id, identity_issuer, identity_subject, authentication_method, assurance, issued_at, last_seen_at, expires_at)
    VALUES ($1, $2, 'ep_op', 'https://idp.example', 'op', 'oauth', 'standard', NOW(), NOW(), NOW() + interval '1 hour')`, [hashCookie(secret), OP]);
  const browser = async (path, body, headers = { cookie: `${SESSION_COOKIE}=${secret}`, origin, 'x-sigil-csrf': '1' }) => {
    const res = await fetch(`${base}/v1/boards${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const made = await browser('', { name: `Cookie ${key()}`, room_id: ROOM });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const added = await browser(`/${made.body.board.board_id}/cards`, { title: 'Decide', idempotency_key: key(), card_type: 'decision', decision: { question: 'Ship?', options: OPTIONS } });
  const path = `/${made.body.board.board_id}/cards/${added.body.card.card_id}/decision/pick`;
  const pick = { option_id: 'yes', version: 1 };
  assert.deepEqual(code(await browser(path, pick, {})), [401, 'UNAUTHENTICATED']);
  assert.deepEqual(code(await browser(path, pick, { cookie: `${SESSION_COOKIE}=${secret}` })), [403, 'CSRF_REJECTED']);
  const picked = await browser(path, pick);
  assert.deepEqual([picked.status, picked.body.card?.decision_pick, picked.body.card?.decided_by_human_id], [200, 'yes', OP]);
});

test('an agent wakes others only when allowlisted, and never from card text', { skip }, async () => {
  const path = await board({ members: [['ep_a', false], ['ep_b', true]] });
  const c = await card(path, { title: '@ep_a wake up', body: '@ep_a mentions: ["ep_a"]' }, 'b');
  assert.deepEqual(c.wakes, []);
  assert.deepEqual((await call('b', 'POST', `${c.path}/comments`, { body: '@ep_a please look' })).body.wakes, []);
  assert.equal(dispatched.length, 0);
  const wake = async (who, target) => (await call(who, 'POST', `${c.path}/comments`, { body: 'x', mentions: [target] })).body.wakes.map((item) => [item.status, item.reason]);
  assert.deepEqual(await wake('a', 'ep_b'), [['refused', 'not_allowlisted']]);
  assert.deepEqual(await wake('b', 'ep_b'), []);
  assert.deepEqual(await wake('b', 'ep_op'), []);
  assert.deepEqual(await wake('b', 'ep_a'), [['sent', null]]);
  assert.deepEqual(dispatched, [{ target: 'ep_a', roomId: ROOM }]);
  assert.deepEqual(code(await call('b', 'POST', `${c.path}/comments`, { body: 'x', mentions: ['ep_out'] })), [400, 'INVALID_REQUEST']);
  const noRoom = await card(await board({ members: [['ep_a', false], ['ep_b', true]], room: null }), { owner_endpoint_id: 'ep_a' }, 'b');
  assert.deepEqual(noRoom.wakes.map((item) => item.reason), ['board_has_no_room']);
});

test('two agents waking each other stop at the limit until a human acts', { skip }, async () => {
  const path = await board({ members: [['ep_a', true], ['ep_b', true]] });
  const c = await card(path);
  const ping = async (turn) => (await call(turn % 2 ? 'b' : 'a', 'POST', `${c.path}/comments`, { body: 'x', mentions: [turn % 2 ? 'ep_a' : 'ep_b'] })).body.wakes[0];
  for (let turn = 0; turn < AGENT_WAKE_LIMIT; turn += 1) assert.equal((await ping(turn)).status, 'sent');
  for (let turn = 0; turn < 2; turn += 1) assert.deepEqual([(await ping(turn)).reason, dispatched.length], ['agent_wake_limit', AGENT_WAKE_LIMIT]);
  // Assigning counts against the same limit.
  assert.equal((await call('a', 'POST', `${c.path}/update`, { owner_endpoint_id: 'ep_b', version: 1 })).body.wakes[0].reason, 'agent_wake_limit');
  // A comment made with the owner's endpoint token does not reset the limit.
  assert.equal((await call('opToken', 'POST', `${c.path}/comments`, { body: 'go on' })).status, 201);
  assert.equal((await ping(0)).reason, 'agent_wake_limit');
  assert.equal((await call('op', 'POST', `${c.path}/comments`, { body: 'go on' })).status, 201);
  assert.equal((await ping(0)).status, 'sent');
  const { rows } = await pool.query(`SELECT status, count(*)::int AS n FROM board_wakes WHERE card_id = $1 GROUP BY status ORDER BY status`, [c.card.card_id]);
  assert.deepEqual(rows, [{ status: 'refused', n: 4 }, { status: 'sent', n: AGENT_WAKE_LIMIT + 1 }]);
});

test('racing agent wakes cannot pass the limit together', { skip }, async () => {
  const path = await board({ members: [['ep_a', true], ['ep_b', true]] });
  const c = await card(path);
  await Promise.all(Array.from({ length: AGENT_WAKE_LIMIT + 4 }, () => call('a', 'POST', `${c.path}/comments`, { body: 'x', mentions: ['ep_b'] })));
  assert.equal(dispatched.length, AGENT_WAKE_LIMIT);
});

test('a human assignment starts one room invocation, and the message carries ids only', { skip }, async () => {
  const path = await board();
  const c = await card(path, { title: 'Private title', body: 'Private body', owner_endpoint_id: 'ep_a' }, 'op');
  assert.deepEqual(c.wakes.map((wake) => [wake.status, wake.reason]), [['sent', null]]);
  const { rows: [wake] } = await pool.query(`SELECT * FROM board_wakes WHERE card_id = $1`, [c.card.card_id]);
  const { rows: invocations } = await pool.query(`SELECT endpoint_id FROM room_invocations WHERE trigger_message_id = $1`, [wake.message_id]);
  assert.deepEqual(invocations, [{ endpoint_id: 'ep_a' }]);
  const { rows: [message] } = await pool.query(`SELECT to_jsonb(e)::text AS raw FROM envelopes e WHERE message_id = $1`, [wake.message_id]);
  assert.ok(message.raw.includes(c.card.card_id));
  assert.equal(/Private (title|body)/.test(message.raw), false);
  // ep_b is on the board but not in the room: recorded, and the write stands.
  const mention = await call('op', 'POST', `${c.path}/comments`, { body: 'x', mentions: ['ep_b'] });
  assert.deepEqual([mention.status, mention.body.wakes[0].reason], [201, 'target_not_invocable_in_room']);
});

test('changed_since pages forward, and filters narrow the list', { skip }, async () => {
  const path = await board();
  const first = await card(path, { labels: ['ops'] });
  await card(path, { owner_endpoint_id: 'ep_a' });
  await card(path, { state: 'blocked' });
  const ids = (res) => res.body.items.map((item) => `${path}/cards/${item.card_id}`);
  const page = await call('a', 'GET', `${path}/cards?limit=2`);
  assert.deepEqual([page.body.items.length, page.body.has_more, 'body' in page.body.items[0]], [2, true, false]);
  const rest = await call('a', 'GET', `${path}/cards?limit=2&changed_since=${page.body.next_changed_since}`);
  assert.deepEqual([rest.body.items.length, rest.body.has_more], [1, false]);
  const poll = `${path}/cards?changed_since=${rest.body.next_changed_since}`;
  assert.deepEqual(ids(await call('a', 'GET', poll)), []);
  await call('b', 'POST', `${first.path}/comments`, { body: 'news' });
  assert.deepEqual(ids(await call('a', 'GET', poll)), [first.path]);
  assert.deepEqual(ids(await call('a', 'GET', `${path}/cards?label=ops`)), [first.path]);
  for (const filter of ['owner=ep_a', 'state=blocked']) assert.equal((await call('a', 'GET', `${path}/cards?${filter}`)).body.items.length, 1, filter);
  for (const bad of ['state=nope', 'changed_since=-1', 'limit=0', 'limit=999', 'owner=%00']) assert.deepEqual(code(await call('a', 'GET', `${path}/cards?${bad}`)), [400, 'INVALID_REQUEST'], bad);
});

test('card detail holds links and comments, and history names who changed what', { skip }, async () => {
  const c = await card(await board(), { max_age_seconds: 60, last_checked_at: new Date(clock.getTime() - 61_000).toISOString() });
  assert.equal(c.card.check_overdue, true);
  assert.equal((await call('a', 'POST', `${c.path}/links`, { url: PR, label: 'PR' })).status, 201);
  assert.deepEqual([(await call('b', 'POST', `${c.path}/links`, { url: PR })).body.duplicate, code(await call('a', 'POST', `${c.path}/links`, { url: 'file:///etc/passwd' }))], [true, [400, 'INVALID_REQUEST']]);
  await call('b', 'POST', `${c.path}/comments`, { body: 'note' });
  await call('op', 'POST', `${c.path}/move`, { state: 'blocked', version: 1 });
  const detail = (await call('a', 'GET', c.path)).body;
  assert.deepEqual([detail.links.map((link) => link.url), detail.comments.map((item) => [item.body, item.created_by_endpoint_id])], [[PR], [['note', 'ep_b']]]);
  const history = (await call('a', 'GET', `${c.path}/history`)).body.items;
  assert.deepEqual(history.map((row) => [row.action, row.actor_endpoint_id, row.actor_human_id]), [['move', 'ep_op', OP], ['comment', 'ep_b', null], ['link', 'ep_a', null], ['create', 'ep_a', null]]);
  assert.deepEqual(history[0].changes, { state: { from: 'inbox', to: 'blocked' } });
});

test('writes and refusals are audited to the endpoint, without text', { skip }, async () => {
  const c = await card(await board(), { title: 'SECRETTEXT', body: 'SECRETTEXT', labels: ['SECRETTEXT'] });
  await call('b', 'POST', `${c.path}/comments`, { body: 'SECRETTEXT' });
  await call('b', 'POST', `${c.path}/move`, { state: 'blocked', version: 9 });
  await call('b', 'POST', `${c.path}/update`, { SECRETTEXT: 1, version: 1 });
  const { rows } = await pool.query(`SELECT event_type, endpoint_id, outcome, reason, to_jsonb(a)::text AS raw FROM audit_events a WHERE object_id = $1`, [c.card.card_id]);
  assert.deepEqual(rows.map((row) => [row.event_type, row.endpoint_id, row.outcome, row.reason]).sort(), [
    ['board.card_comment', 'ep_b', 'accepted', null], ['board.card_create', 'ep_a', 'accepted', null],
    ['board.card_move', 'ep_b', 'refused', 'VERSION_CONFLICT'], ['board.card_update', 'ep_b', 'refused', 'INVALID_REQUEST'],
  ]);
  assert.equal(rows.some((row) => row.raw.includes('SECRETTEXT')), false);
});

test('each endpoint has its own board call limit', { skip }, async () => {
  const minute = new Date(Math.floor(clock.getTime() / 60_000) * 60_000).toISOString();
  for (let i = 0; i < BOARD_CALLS_PER_MINUTE.agent; i += 1) await repository.reserveRateLimit('board_api', 'ep_a', minute, BOARD_CALLS_PER_MINUTE.agent);
  assert.deepEqual(code(await call('a', 'GET', '')), [429, 'RATE_LIMITED']);
  assert.equal((await call('b', 'GET', '')).status, 200);
});

// Some bot hosts can send only one secret to the ingress hostname, so a bot
// listed in the Access config authenticates with its Access service token alone.
async function accessCall(assertion, method, path, body) {
  const res = await fetch(`${ingressUrl}/v1/boards${path}`, {
    method, headers: { ...(assertion ? { 'cf-access-jwt-assertion': assertion } : {}), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('an Access service token alone reads a card and comments as its bot, with the same audit rows', { skip }, async () => {
  const c = await card(await board());
  const read = await accessCall(accessAssertion('a'), 'GET', c.path);
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.card.card_id, c.card.card_id);
  const posted = await accessCall(accessAssertion('a'), 'POST', `${c.path}/comments`, { body: 'ACCESSTEXT' });
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  assert.equal(posted.body.comment.created_by_endpoint_id, 'ep_a');
  const { rows } = await pool.query(`SELECT event_type, subject_id, endpoint_id, outcome, payload->>'via' AS via, to_jsonb(a)::text AS raw FROM audit_events a WHERE object_id = $1 AND event_type = 'board.card_comment'`, [c.card.card_id]);
  assert.deepEqual(rows.map((row) => [row.event_type, row.subject_id, row.endpoint_id, row.outcome, row.via]), [['board.card_comment', 'ep_a', 'ep_a', 'accepted', 'ingress']]);
  assert.ok(!rows[0].raw.includes('ACCESSTEXT'));
  assert.ok(!rows[0].raw.includes(ACCESS_CLIENTS.a));
});

test('an Access token is refused when bad, and acts only as the bot it is mapped to', { skip }, async () => {
  const c = await card(await board());
  // The out bot is not on this board: the same answer as a missing board.
  assert.deepEqual(code(await accessCall(accessAssertion('out'), 'GET', c.path)), [404, 'BOARD_NOT_FOUND']);
  assert.deepEqual(code(await accessCall(accessAssertion('out'), 'POST', `${c.path}/comments`, { body: 'x' })), [404, 'BOARD_NOT_FOUND']);
  const nowSeconds = Math.floor(clock.getTime() / 1000);
  for (const assertion of [
    null,
    accessAssertion('a', { exp: nowSeconds - 1 }),
    accessAssertion('a', { aud: ['0'.repeat(64)] }),
    accessAssertion('a', { iss: 'https://other.cloudflareaccess.com' }),
    accessAssertion('a', {}, crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey),
    accessAssertion('unlisted.access'),
    accessAssertion('a', { sub: 'person', email: 'someone@example.com' }),
  ]) {
    assert.deepEqual(code(await accessCall(assertion, 'GET', c.path)), [401, 'UNAUTHENTICATED']);
    assert.deepEqual(code(await accessCall(assertion, 'POST', `${c.path}/comments`, { body: 'x' })), [401, 'UNAUTHENTICATED']);
  }
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM board_card_comments WHERE card_id = $1`, [c.card.card_id]);
  assert.equal(rows[0].n, 0);
});

test('an Access call counts against its bot endpoint board limit, like its reply token', { skip }, async () => {
  const minute = new Date(Math.floor(clock.getTime() / 60_000) * 60_000).toISOString();
  for (let i = 0; i < BOARD_CALLS_PER_MINUTE.agent; i += 1) await repository.reserveRateLimit('board_api', 'ep_a', minute, BOARD_CALLS_PER_MINUTE.agent);
  assert.deepEqual(code(await accessCall(accessAssertion('a'), 'GET', '')), [429, 'RATE_LIMITED']);
  assert.equal((await accessCall(accessAssertion('out'), 'GET', '')).status, 200);
});

test('only the signed-in owner can rename, attach a room, archive, or delete a board, and archive/delete release the name', { skip }, async () => {
  const made = await call('op', 'POST', '', { name: 'Lifecycle' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const path = `/${made.body.board.board_id}`;
  assert.equal(made.body.board.room_id, null);
  assert.equal(made.body.board.archived_at, null);
  assert.equal((await call('op', 'POST', `${path}/members`, { endpoint_id: 'ep_guest', may_wake: false })).status, 200);
  assert.equal((await call('op', 'POST', `${path}/members`, { endpoint_id: 'ep_a', may_wake: false })).status, 200);

  // Non-owner human and agent are refused.
  for (const who of ['guest', 'opAgent']) {
    assert.equal((await call(who, 'POST', `${path}/update`, { name: 'Hijack' })).status, 403, who);
    assert.equal((await call(who, 'POST', `${path}/archive`, {})).status, 403, who);
    assert.equal((await call(who, 'DELETE', path)).status, 403, who);
  }

  // The owner's endpoint token is readable by a local agent, so it cannot
  // rename, re-point the room, archive, or delete either.
  assert.deepEqual(code(await call('opToken', 'POST', `${path}/update`, { name: 'Token Rename' })), [403, 'HUMAN_CONTEXT_REQUIRED']);
  assert.deepEqual(code(await call('opToken', 'POST', `${path}/update`, { room_id: ROOM })), [403, 'HUMAN_CONTEXT_REQUIRED']);
  assert.deepEqual(code(await call('opToken', 'POST', `${path}/archive`, {})), [403, 'HUMAN_CONTEXT_REQUIRED']);
  assert.deepEqual(code(await call('opToken', 'DELETE', path)), [403, 'HUMAN_CONTEXT_REQUIRED']);

  // Room attachment verifies membership, and rename enforces active uniqueness.
  assert.deepEqual(code(await call('op', 'POST', `${path}/update`, { room_id: 'room_missing' })), [404, 'ROOM_NOT_FOUND']);
  const attached = await call('op', 'POST', `${path}/update`, { room_id: ROOM, name: 'Lifecycle Renamed' });
  assert.equal(attached.status, 200, JSON.stringify(attached.body));
  assert.equal(attached.body.board.room_id, ROOM);
  assert.equal(attached.body.board.name, 'Lifecycle Renamed');

  const other = await call('op', 'POST', '', { name: 'Other Active' });
  assert.equal(other.status, 201);
  assert.deepEqual(code(await call('op', 'POST', `${path}/update`, { name: 'other active' })), [409, 'BOARD_NAME_TAKEN']);

  // Create a card so we can verify board_card_history survives delete.
  const c = await card(path, { title: 'Keep history' });

  // Archive releases the name, hides from list, and blocks writes.
  const archived = await call('op', 'POST', `${path}/archive`, {});
  assert.equal(archived.status, 200);
  assert.ok(archived.body.board.archived_at);
  const activeIds = (await call('op', 'GET', '')).body.items.map((b) => b.board_id);
  assert.ok(!activeIds.includes(made.body.board.board_id));
  assert.deepEqual(code(await call('op', 'POST', `${path}/cards`, { title: 'Blocked', idempotency_key: key() })), [409, 'BOARD_ARCHIVED']);
  assert.equal((await call('op', 'POST', '', { name: 'Lifecycle Renamed' })).status, 201);

  // Delete hides the board completely, releases the name, and keeps history intact.
  const path2 = `/${other.body.board.board_id}`;
  const deleted = await call('op', 'DELETE', path2);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.deleted, true);
  assert.deepEqual(code(await call('op', 'GET', path2)), [404, 'BOARD_NOT_FOUND']);
  assert.equal((await call('op', 'POST', '', { name: 'Other Active' })).status, 201);

  assert.equal((await call('op', 'DELETE', path)).status, 200);
  assert.deepEqual(code(await call('op', 'GET', path)), [404, 'BOARD_NOT_FOUND']);
  const { rows: histRows } = await pool.query(`SELECT count(*)::int AS n FROM board_card_history WHERE card_id = $1`, [c.card.card_id]);
  assert.equal(histRows[0].n, 1);
});

// Every way of changing a board, for the authorization tests below.
const BOARD_CHANGES = (path) => [
  ['attach', 'POST', `${path}/update`, { room_id: ROOM }],
  ['member put', 'POST', `${path}/members`, { endpoint_id: 'ep_out', may_wake: true }],
  ['member remove', 'POST', `${path}/members/ep_a/remove`, {}],
  ['archive', 'POST', `${path}/archive`, {}],
  ['delete', 'DELETE', path, undefined],
];

test('a board looks missing to every board change from a non-member or a removed member', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]], room: null });
  const refused = async (label) => {
    for (const [name, method, target, body] of BOARD_CHANGES(path)) {
      assert.deepEqual(code(await call('guest', method, target, body)), [404, 'BOARD_NOT_FOUND'], `${label}: ${name}`);
    }
  };
  await refused('non-member');
  assert.equal((await call('op', 'POST', `${path}/members`, { endpoint_id: 'ep_guest' })).status, 200);
  assert.equal((await call('guest', 'GET', path)).status, 200);
  assert.deepEqual(code(await call('guest', 'POST', `${path}/members/ep_a/remove`, {})), [403, 'ROUTE_NOT_AUTHORIZED']);
  assert.equal((await call('op', 'POST', `${path}/members/ep_guest/remove`, {})).status, 200);
  await refused('removed member');
  const after = await call('op', 'GET', path);
  assert.equal(after.body.board.room_id, null);
  assert.deepEqual(after.body.members.map((member) => member.endpoint_id).sort(), ['ep_a', 'ep_op']);
});

test('a board goes only into a room its owner is in now', { skip }, async () => {
  const path = await board({ members: [], room: null });
  for (const [id, removed] of [['room_never', false], ['room_left', true]]) {
    await repository.createRoom({ conversationId: id, workspaceId: 'ws_usr_guest', name: id, createdByHumanId: 'usr_guest', ownerEndpointId: 'ep_guest', now: clock });
    if (removed) {
      await repository.addRoomMember({ conversationId: id, endpointId: 'ep_op', role: 'member', addedByHumanId: 'usr_guest', now: clock });
      await pool.query(`UPDATE conversation_members SET removed_at = NOW() WHERE conversation_id = $1 AND endpoint_id = 'ep_op'`, [id]);
    }
    assert.deepEqual(code(await call('op', 'POST', `${path}/update`, { room_id: id })), [404, 'ROOM_NOT_FOUND'], id);
    assert.deepEqual(code(await call('op', 'POST', '', { name: `In ${id}`, room_id: id })), [404, 'ROOM_NOT_FOUND'], id);
  }
  assert.equal((await call('op', 'GET', path)).body.board.room_id, null);
});

test('adding a member again changes whether they may wake others', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  const mayWake = async () => (await call('op', 'GET', path)).body.members.find((member) => member.endpoint_id === 'ep_a').may_wake;
  for (const next of [true, false]) {
    assert.equal((await call('op', 'POST', `${path}/members`, { endpoint_id: 'ep_a', may_wake: next })).status, 200);
    assert.equal(await mayWake(), next);
  }
});

test('assignment and mention write inbox items, including refused wakes and humans without wakes', { skip }, async () => {
  const path = await board({ members: [['ep_a', false], ['ep_b', false], ['ep_guest', false]] });
  const assigned = await card(path, { title: 'SECRETTEXT', owner_endpoint_id: 'ep_a' }, 'op');
  assert.equal(assigned.wakes.length, 1);
  const agentInbox = await call('a', 'GET', `${path}/inbox`);
  assert.equal(agentInbox.status, 200, JSON.stringify(agentInbox.body));
  assert.equal(agentInbox.body.items.length, 1);
  assert.deepEqual(
    [agentInbox.body.items[0].reason, agentInbox.body.items[0].card_id, agentInbox.body.items[0].wake_id, agentInbox.body.items[0].card_title, agentInbox.body.items[0].acked_at],
    ['assignment', assigned.card.card_id, assigned.wakes[0].wake_id, 'SECRETTEXT', null],
  );
  assert.deepEqual(agentInbox.body.read_position, { last_acked_seq: 0, updated_at: null });
  assert.ok(agentInbox.body.untrusted_fields.includes('items[].card_title'));

  const humanCard = await card(path, { owner_endpoint_id: 'ep_guest' }, 'op');
  assert.deepEqual(humanCard.wakes, []);
  const humanInbox = await call('guest', 'GET', `${path}/inbox`);
  assert.equal(humanInbox.body.items.length, 1);
  assert.deepEqual([humanInbox.body.items[0].reason, humanInbox.body.items[0].wake_id, humanInbox.body.items[0].target_endpoint_id], ['assignment', null, 'ep_guest']);
  const { rows: humanWakes } = await pool.query(`SELECT count(*)::int AS n FROM board_wakes WHERE card_id = $1`, [humanCard.card.card_id]);
  assert.equal(humanWakes[0].n, 0);

  const self = await card(path, { owner_endpoint_id: 'ep_op' }, 'op');
  assert.equal((await call('op', 'GET', `${path}/inbox`)).body.items.length, 0);
  assert.equal(self.wakes.length, 0);

  const refused = await card(path, { owner_endpoint_id: 'ep_b' }, 'a');
  assert.deepEqual(refused.wakes.map((wake) => [wake.status, wake.reason]), [['refused', 'not_allowlisted']]);
  const refusedInbox = await call('b', 'GET', `${path}/inbox`);
  assert.equal(refusedInbox.body.items.length, 1);
  assert.deepEqual([refusedInbox.body.items[0].reason, refusedInbox.body.items[0].wake_status, refusedInbox.body.items[0].wake_reason], ['assignment', 'refused', 'not_allowlisted']);

  const mention = await call('op', 'POST', `${assigned.path}/comments`, { body: 'SECRETTEXT', mentions: ['ep_guest', 'ep_b'] });
  assert.equal(mention.status, 201);
  const guestAfter = await call('guest', 'GET', `${path}/inbox?reason=mention`);
  assert.equal(guestAfter.body.items.length, 1);
  assert.deepEqual([guestAfter.body.items[0].reason, guestAfter.body.items[0].wake_id, guestAfter.body.items[0].comment_id], ['mention', null, mention.body.comment.comment_id]);
  const bMention = await call('b', 'GET', `${path}/inbox?reason=mention`);
  assert.equal(bMention.body.items[0].wake_id, mention.body.wakes.find((wake) => wake.target_endpoint_id === 'ep_b').wake_id);

  const receipts = (await call('a', 'GET', assigned.path)).body.inbox_receipts;
  assert.ok(receipts.some((row) => row.target_endpoint_id === 'ep_a' && row.reason === 'assignment' && row.acked_at === null));
  assert.ok(receipts.some((row) => row.target_endpoint_id === 'ep_guest' && row.reason === 'mention'));
});

test('inbox reads stay read-only, filter, and let only the owner inspect another member', { skip }, async () => {
  const path = await board({ members: [['ep_a', false], ['ep_guest', false]] });
  const first = await card(path, { owner_endpoint_id: 'ep_a' }, 'op');
  const second = await card(path, { owner_endpoint_id: 'ep_a' }, 'op');
  await card(path, { owner_endpoint_id: 'ep_guest' }, 'op');
  const before = await call('a', 'GET', `${path}/inbox`);
  assert.equal(before.body.items.length, 2);
  assert.equal(before.body.has_more, false);
  assert.equal(before.body.next_after_seq, null);
  const again = await call('a', 'GET', `${path}/inbox`);
  assert.deepEqual(again.body.items.map((item) => item.inbox_item_id), before.body.items.map((item) => item.inbox_item_id));
  assert.equal(again.body.items[0].acked_at, null);
  const filtered = await call('a', 'GET', `${path}/inbox?card_id=${first.card.card_id}`);
  assert.equal(filtered.body.items.length, 1);
  assert.equal(filtered.body.items[0].card_id, first.card.card_id);
  assert.notEqual(filtered.body.items[0].card_id, second.card.card_id);
  assert.equal((await call('a', 'GET', `${path}/inbox?reason=mention`)).body.items.length, 0);
  assert.deepEqual(code(await call('a', 'GET', `${path}/inbox?endpoint_id=ep_guest`)), [403, 'FORBIDDEN']);
  assert.deepEqual(code(await call('a', 'GET', `${path}/inbox?endpoint_id=all`)), [403, 'FORBIDDEN']);
  const ownerView = await call('op', 'GET', `${path}/inbox?endpoint_id=ep_a`);
  assert.equal(ownerView.body.items.length, 2);
  assert.equal(ownerView.body.items[0].target_endpoint_id, 'ep_a');
  assert.ok(ownerView.body.read_position);
  const all = await call('op', 'GET', `${path}/inbox?endpoint_id=all`);
  assert.equal(all.body.items.length, 3);
  assert.equal(all.body.read_position, null);
  assert.deepEqual(code(await call('guest', 'GET', `${path}/inbox?include_acked=maybe`)), [400, 'INVALID_REQUEST']);
  assert.deepEqual(code(await call('a', 'GET', `${path}/inbox?limit=0`)), [400, 'INVALID_REQUEST']);
  assert.deepEqual(code(await call('a', 'GET', `${path}/inbox?after_seq=0`)), [400, 'INVALID_REQUEST']);
  assert.deepEqual(code(await call('out', 'GET', `${path}/inbox`)), [404, 'BOARD_NOT_FOUND']);
});

test('only the target acks an inbox item, by item id or wake id, and acks stay idempotent', { skip }, async () => {
  const path = await board({ members: [['ep_a', false], ['ep_b', false], ['ep_guest', false]] });
  const assigned = await card(path, { title: 'SECRETTEXT', owner_endpoint_id: 'ep_a' }, 'op');
  const item = (await call('a', 'GET', `${path}/inbox`)).body.items[0];
  assert.deepEqual(code(await call('b', 'POST', `${path}/inbox/${item.inbox_item_id}/ack`, {})), [403, 'FORBIDDEN']);
  assert.deepEqual(code(await call('a', 'POST', `${path}/inbox/binb_${'0'.repeat(32)}/ack`, {})), [404, 'NOT_FOUND']);
  assert.deepEqual(code(await call('out', 'POST', `${path}/inbox/${item.inbox_item_id}/ack`, {})), [404, 'BOARD_NOT_FOUND']);

  const acked = await call('a', 'POST', `${path}/inbox/${item.inbox_item_id}/ack`, {});
  assert.equal(acked.status, 200, JSON.stringify(acked.body));
  assert.equal(acked.body.already_acked, false);
  assert.equal(acked.body.item.acked_by_endpoint_id, 'ep_a');
  assert.ok(acked.body.item.acked_at);
  assert.equal(acked.body.read_position.last_acked_seq, item.seq);
  assert.ok(acked.body.untrusted_fields.includes('item.card_title'));
  assert.equal((await call('a', 'GET', `${path}/inbox`)).body.items.length, 0);
  assert.equal((await call('a', 'GET', `${path}/inbox?include_acked=true`)).body.items.length, 1);

  const again = await call('a', 'POST', `${path}/inbox/${assigned.wakes[0].wake_id}/ack`, {});
  assert.equal(again.status, 200);
  assert.equal(again.body.already_acked, true);
  assert.equal(again.body.item.acked_at, acked.body.item.acked_at);
  assert.equal(again.body.read_position.last_acked_seq, item.seq);

  const humanCard = await card(path, { owner_endpoint_id: 'ep_guest' }, 'op');
  const humanItem = (await call('guest', 'GET', `${path}/inbox`)).body.items[0];
  assert.equal(humanItem.card_id, humanCard.card.card_id);
  assert.equal((await call('guest', 'POST', `${path}/inbox/${humanItem.inbox_item_id}/ack`, {})).status, 200);

  const { rows } = await pool.query(`SELECT event_type, endpoint_id, outcome, to_jsonb(a)::text AS raw FROM audit_events a WHERE event_type LIKE 'board.inbox%' AND payload->>'board_id' = $1`, [path.slice(1)]);
  assert.ok(rows.some((row) => row.event_type === 'board.inbox_list' && row.endpoint_id === 'ep_a' && row.outcome === 'accepted'));
  assert.ok(rows.some((row) => row.event_type === 'board.inbox_ack' && row.endpoint_id === 'ep_a' && row.outcome === 'accepted'));
  assert.equal(rows.some((row) => row.raw.includes('SECRETTEXT')), false);
});

test('ack-through advances the read position and never moves it backwards', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  await card(path, { owner_endpoint_id: 'ep_a' }, 'op');
  await card(path, { owner_endpoint_id: 'ep_a' }, 'op');
  await card(path, { owner_endpoint_id: 'ep_a' }, 'op');
  const items = (await call('a', 'GET', `${path}/inbox`)).body.items;
  assert.equal(items.length, 3);
  assert.deepEqual(items.map((item) => item.seq), [...items.map((item) => item.seq)].sort((a, b) => a - b));

  const through = await call('a', 'POST', `${path}/inbox/ack-through`, { seq: items[1].seq });
  assert.equal(through.status, 200, JSON.stringify(through.body));
  assert.equal(through.body.acked_count, 2);
  assert.equal(through.body.read_position.last_acked_seq, items[1].seq);
  const unread = await call('a', 'GET', `${path}/inbox`);
  assert.deepEqual(unread.body.items.map((item) => item.seq), [items[2].seq]);

  const back = await call('a', 'POST', `${path}/inbox/ack-through`, { seq: items[0].seq });
  assert.equal(back.status, 200);
  assert.equal(back.body.acked_count, 0);
  assert.equal(back.body.read_position.last_acked_seq, items[1].seq);

  const last = await call('a', 'POST', `${path}/inbox/${items[2].inbox_item_id}/ack`, {});
  assert.equal(last.body.read_position.last_acked_seq, items[2].seq);
  const older = await call('a', 'POST', `${path}/inbox/${items[0].inbox_item_id}/ack`, {});
  assert.equal(older.body.already_acked, true);
  assert.equal(older.body.read_position.last_acked_seq, items[2].seq);

  assert.deepEqual(code(await call('a', 'POST', `${path}/inbox/ack-through`, { seq: 0 })), [400, 'INVALID_REQUEST']);
  assert.deepEqual(code(await call('a', 'POST', `${path}/inbox/ack-through`, { seq: 1.5 })), [400, 'INVALID_REQUEST']);
});

test('an archived board still lists inbox items and refuses acks', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  await card(path, { owner_endpoint_id: 'ep_a' }, 'op');
  const item = (await call('a', 'GET', `${path}/inbox`)).body.items[0];
  assert.equal((await call('op', 'POST', `${path}/archive`, {})).status, 200);
  assert.equal((await call('a', 'GET', `${path}/inbox`)).status, 200);
  assert.deepEqual(code(await call('a', 'POST', `${path}/inbox/${item.inbox_item_id}/ack`, {})), [409, 'BOARD_ARCHIVED']);
  assert.deepEqual(code(await call('a', 'POST', `${path}/inbox/ack-through`, { seq: item.seq })), [409, 'BOARD_ARCHIVED']);
});

test('the owner lists refused, failed and old unacked wakes, and nobody else can', { skip }, async () => {
  const path = await board({ members: [['ep_a', false], ['ep_b', false], ['ep_guest', false]] });
  const refused = await card(path, { title: 'SECRETTEXT', owner_endpoint_id: 'ep_b' }, 'a');
  assert.deepEqual(refused.wakes.map((wake) => [wake.status, wake.reason]), [['refused', 'not_allowlisted']]);
  const sent = await card(path, { title: 'SECRETTEXT', owner_endpoint_id: 'ep_a' }, 'op');
  assert.equal(sent.wakes[0].status, 'sent');
  const failedId = `bwake_${'ab'.repeat(16)}`;
  await pool.query(
    `INSERT INTO board_wakes (wake_id, board_id, card_id, actor_endpoint_id, actor_kind, target_endpoint_id, trigger, channel, status, reason, created_at, finished_at)
     VALUES ($1, $2, $3, 'ep_op', 'human', 'ep_a', 'mention', 'bridge', 'failed', 'dispatch_error', $4, $4)`,
    [failedId, path.slice(1), sent.card.card_id, clock],
  );
  await pool.query(
    `INSERT INTO board_inbox_items (inbox_item_id, board_id, card_id, wake_id, target_endpoint_id, actor_endpoint_id, reason, created_at)
     VALUES ($1, $2, $3, $4, 'ep_a', 'ep_op', 'mention', $5)`,
    [`binb_${'cd'.repeat(16)}`, path.slice(1), sent.card.card_id, failedId, clock],
  );

  const listed = await call('op', 'GET', `${path}/wakes?attention=true`);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.stale_minutes, 30);
  assert.equal(listed.body.has_more, false);
  assert.equal(listed.body.next_before, null);
  assert.ok(listed.body.untrusted_fields.includes('wakes[].card_title'));
  const reasons = Object.fromEntries(listed.body.wakes.map((wake) => [wake.wake_id, wake.attention_reason]));
  assert.equal(reasons[refused.wakes[0].wake_id], 'refused');
  assert.equal(reasons[failedId], 'failed');
  assert.equal(reasons[sent.wakes[0].wake_id], undefined);
  assert.equal(listed.body.wakes.find((wake) => wake.wake_id === refused.wakes[0].wake_id).card_title, 'SECRETTEXT');

  await pool.query(`UPDATE board_wakes SET created_at = $2 WHERE wake_id = $1`, [sent.wakes[0].wake_id, new Date(clock.getTime() - 31 * 60_000)]);
  const stale = await call('op', 'GET', `${path}/wakes?attention=true`);
  assert.equal(stale.body.wakes.find((wake) => wake.wake_id === sent.wakes[0].wake_id)?.attention_reason, 'unacked');

  const acked = await call('b', 'POST', `${path}/inbox/${refused.wakes[0].wake_id}/ack`, {});
  assert.equal(acked.status, 200);
  const afterAck = await call('op', 'GET', `${path}/wakes?attention=true`);
  assert.equal(afterAck.body.wakes.some((wake) => wake.wake_id === refused.wakes[0].wake_id), false);

  const all = await call('op', 'GET', `${path}/wakes`);
  assert.ok(all.body.wakes.length >= 3);
  assert.deepEqual(all.body.wakes.map((wake) => wake.created_at), [...all.body.wakes.map((wake) => wake.created_at)].sort().reverse());
  assert.equal((await call('op', 'GET', `${path}/wakes?status=failed`)).body.wakes.every((wake) => wake.status === 'failed'), true);
  assert.equal((await call('op', 'GET', `${path}/wakes?card_id=${refused.card.card_id}`)).body.wakes.every((wake) => wake.card_id === refused.card.card_id), true);

  assert.deepEqual(code(await call('guest', 'GET', `${path}/wakes`)), [403, 'FORBIDDEN']);
  assert.deepEqual(code(await call('opAgent', 'GET', `${path}/wakes`)), [403, 'FORBIDDEN']);
  assert.deepEqual(code(await call('a', 'GET', `${path}/wakes`)), [404, 'NOT_FOUND']);
  assert.deepEqual(code(await call('opToken', 'GET', `${path}/wakes`)), [403, 'HUMAN_CONTEXT_REQUIRED']);
  const foreign = await board({ members: [['ep_a', false]] });
  assert.deepEqual(code(await call('guest', 'GET', `${foreign}/wakes`)), [404, 'BOARD_NOT_FOUND']);
  assert.deepEqual(code(await call('op', 'GET', `${path}/wakes?attention=maybe`)), [400, 'INVALID_REQUEST']);
  assert.deepEqual(code(await call('op', 'GET', `${path}/wakes?stale_minutes=0`)), [400, 'INVALID_REQUEST']);
  assert.deepEqual(code(await call('op', 'GET', `${path}/wakes?limit=0`)), [400, 'INVALID_REQUEST']);

  const { rows } = await pool.query(`SELECT event_type, outcome, to_jsonb(a)::text AS raw FROM audit_events a WHERE event_type = 'board.wakes_list' AND payload->>'board_id' = $1`, [path.slice(1)]);
  assert.ok(rows.some((row) => row.outcome === 'accepted'));
  assert.equal(rows.some((row) => row.raw.includes('SECRETTEXT')), false);
});

test('the owner redelivers a wake through the same wake rules, and a missing target is refused', { skip }, async () => {
  const path = await board({ members: [['ep_a', false], ['ep_b', false]] });
  const refused = await card(path, { title: 'SECRETTEXT', owner_endpoint_id: 'ep_a' }, 'b');
  assert.deepEqual(refused.wakes.map((wake) => [wake.status, wake.reason]), [['refused', 'not_allowlisted']]);
  const originalId = refused.wakes[0].wake_id;

  assert.deepEqual(code(await call('guest', 'POST', `${path}/wakes/${originalId}/redeliver`, {})), [404, 'BOARD_NOT_FOUND']);
  assert.deepEqual(code(await call('opAgent', 'POST', `${path}/wakes/${originalId}/redeliver`, {})), [403, 'FORBIDDEN']);
  assert.deepEqual(code(await call('a', 'POST', `${path}/wakes/${originalId}/redeliver`, {})), [404, 'NOT_FOUND']);
  assert.deepEqual(code(await call('opToken', 'POST', `${path}/wakes/${originalId}/redeliver`, {})), [403, 'HUMAN_CONTEXT_REQUIRED']);
  assert.deepEqual(code(await call('op', 'POST', `${path}/wakes/bwake_${'0'.repeat(32)}/redeliver`, {})), [404, 'NOT_FOUND']);

  const again = await call('op', 'POST', `${path}/wakes/${originalId}/redeliver`, {});
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.equal(again.body.original_wake_id, originalId);
  assert.equal(again.body.wake.target_endpoint_id, 'ep_a');
  assert.equal(again.body.wake.trigger, 'assignment');
  assert.equal(again.body.wake.board_id, path.slice(1));
  assert.equal(again.body.wake.card_id, refused.card.card_id);
  assert.equal(again.body.wake.card_title, 'SECRETTEXT');
  assert.equal(again.body.wake.card_state, refused.card.state);
  assert.ok(again.body.wake.inbox_item_id);
  assert.equal(again.body.wake.acked_at, null);
  assert.equal(again.body.wake.acked_by_endpoint_id, null);
  assert.ok(again.body.wake.created_at);
  assert.ok(again.body.wake.finished_at);
  assert.equal(again.body.wake.attention_reason, null);
  assert.equal(typeof again.body.wake.message_id, 'string');
  assert.ok(again.body.untrusted_fields.includes('wake.card_title'));
  assert.notEqual(again.body.wake.wake_id, originalId);
  assert.equal(again.body.wake.status, 'sent');
  const inbox = await call('a', 'GET', `${path}/inbox?include_acked=true`);
  assert.ok(inbox.body.items.some((item) => item.wake_id === again.body.wake.wake_id));
  // The event keeps one inbox item, now on the new wake.
  assert.equal(inbox.body.items.filter((item) => item.card_id === refused.card.card_id).length, 1);
  assert.equal(inbox.body.items.some((item) => item.wake_id === originalId), false);
  const { rows: original } = await pool.query(`SELECT status, reason, redelivered_from FROM board_wakes WHERE wake_id = $1`, [originalId]);
  assert.deepEqual(original[0], { status: 'refused', reason: 'not_allowlisted', redelivered_from: null });

  const replay = await call('op', 'POST', `${path}/wakes/${originalId}/redeliver`, {});
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.original_wake_id, originalId);
  assert.equal(replay.body.wake.wake_id, again.body.wake.wake_id);
  assert.equal(replay.body.wake.status, 'sent');
  assert.equal(replay.body.wake.message_id, again.body.wake.message_id);
  assert.ok(replay.body.untrusted_fields.includes('wake.card_title'));
  const { rows: children } = await pool.query(`SELECT count(*)::int AS n FROM board_wakes WHERE redelivered_from = $1`, [originalId]);
  assert.equal(children[0].n, 1);
  const { rows: messages } = await pool.query(`SELECT count(*)::int AS n FROM room_invocations WHERE trigger_message_id = $1`, [again.body.wake.message_id]);
  assert.equal(messages[0].n, 1);

  const hidden = await call('op', 'GET', `${path}/wakes?attention=true`);
  assert.equal(hidden.body.wakes.some((wake) => wake.wake_id === originalId), false);
  const kept = (await call('op', 'GET', `${path}/wakes`)).body.wakes.find((wake) => wake.wake_id === originalId);
  assert.deepEqual({ status: kept.status, reason: kept.reason }, { status: 'refused', reason: 'not_allowlisted' });

  // An ack that names the original wake id still finds the moved item.
  const ackByOld = await call('a', 'POST', `${path}/inbox/${originalId}/ack`, {});
  assert.equal(ackByOld.status, 200, JSON.stringify(ackByOld.body));
  assert.equal(ackByOld.body.item.wake_id, again.body.wake.wake_id);
  const replayAfterAck = await call('op', 'POST', `${path}/wakes/${originalId}/redeliver`, {});
  assert.equal(replayAfterAck.status, 200, JSON.stringify(replayAfterAck.body));
  assert.equal(replayAfterAck.body.wake.wake_id, again.body.wake.wake_id);

  const other = await card(path, { owner_endpoint_id: 'ep_a' }, 'b');
  assert.equal((await call('op', 'POST', `${path}/members/ep_a/remove`, {})).status, 200);
  assert.deepEqual(code(await call('op', 'POST', `${path}/wakes/${other.wakes[0].wake_id}/redeliver`, {})), [409, 'TARGET_NOT_BOARD_MEMBER']);
  assert.equal((await call('op', 'POST', `${path}/wakes/${originalId}/redeliver`, {})).status, 200);

  const archivedPath = await board({ members: [['ep_a', false]] });
  const archivedCard = await card(archivedPath, { owner_endpoint_id: 'ep_a' }, 'op');
  assert.equal((await call('op', 'POST', `${archivedPath}/archive`, {})).status, 200);
  assert.equal((await call('op', 'GET', `${archivedPath}/wakes?attention=true`)).status, 200);
  assert.deepEqual(code(await call('op', 'POST', `${archivedPath}/wakes/${archivedCard.wakes[0].wake_id}/redeliver`, {})), [409, 'BOARD_ARCHIVED']);

  const { rows } = await pool.query(`SELECT event_type, outcome, to_jsonb(a)::text AS raw FROM audit_events a WHERE event_type = 'board.wake_redeliver' AND payload->>'board_id' = $1`, [path.slice(1)]);
  const accepted = rows.filter((row) => row.outcome === 'accepted');
  assert.ok(accepted.length >= 2);
  for (const row of accepted) {
    assert.ok(row.raw.includes(originalId));
    assert.ok(row.raw.includes(again.body.wake.wake_id));
    assert.equal(row.raw.includes('SECRETTEXT'), false);
  }
  assert.ok(accepted.some((row) => row.raw.includes('"status": "pending"')));
  assert.ok(accepted.some((row) => row.raw.includes('"status": "sent"')));
});

test('redelivery does not reset the card agent wake allowance', { skip }, async () => {
  const path = await board({ members: [['ep_a', true], ['ep_b', true]] });
  const c = await card(path);
  const ping = async (turn) => (await call(turn % 2 ? 'b' : 'a', 'POST', `${c.path}/comments`, { body: 'x', mentions: [turn % 2 ? 'ep_a' : 'ep_b'] })).body.wakes[0];
  for (let turn = 0; turn < AGENT_WAKE_LIMIT; turn += 1) assert.equal((await ping(turn)).status, 'sent');
  const blocked = await ping(0);
  assert.equal(blocked.reason, 'agent_wake_limit');
  const { rows: before } = await pool.query(`SELECT agent_wakes FROM board_cards WHERE card_id = $1`, [c.card.card_id]);
  assert.equal(before[0].agent_wakes, AGENT_WAKE_LIMIT);
  const again = await call('op', 'POST', `${path}/wakes/${blocked.wake_id}/redeliver`, {});
  assert.equal(again.status, 201, JSON.stringify(again.body));
  const { rows: after } = await pool.query(`SELECT agent_wakes FROM board_cards WHERE card_id = $1`, [c.card.card_id]);
  assert.equal(after[0].agent_wakes, AGENT_WAKE_LIMIT);
  assert.equal((await ping(1)).reason, 'agent_wake_limit');
  assert.equal((await call('op', 'POST', `${c.path}/comments`, { body: 'go on' })).status, 201);
  assert.equal((await ping(0)).status, 'sent');
});

test('redelivery refuses an acked wake and a young pending or sent wake', { skip }, async () => {
  const path = await board({ members: [['ep_a', false], ['ep_b', false]] });
  const sent = await card(path, { owner_endpoint_id: 'ep_a' }, 'op');
  const sentId = sent.wakes[0].wake_id;
  assert.deepEqual(code(await call('op', 'POST', `${path}/wakes/${sentId}/redeliver`, {})), [409, 'WAKE_NOT_ATTENTION']);
  await pool.query(`UPDATE board_wakes SET status = 'pending', finished_at = NULL, created_at = $2 WHERE wake_id = $1`, [sentId, clock]);
  assert.deepEqual(code(await call('op', 'POST', `${path}/wakes/${sentId}/redeliver`, {})), [409, 'WAKE_NOT_ATTENTION']);
  await pool.query(`UPDATE board_wakes SET created_at = $2 WHERE wake_id = $1`, [sentId, new Date(clock.getTime() - 31 * 60_000)]);
  // The row was really sent, then flipped back to pending for the age check.
  // Drop the stored room send so this case is an unsent wake, not a lost status write.
  await pool.query(`DELETE FROM idempotency_keys WHERE endpoint_id = 'ep_op' AND idempotency_key = $1`, [`room:${ROOM}:board_wake:${sentId}`]);
  const again = await call('op', 'POST', `${path}/wakes/${sentId}/redeliver`, {});
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.equal(again.body.wake.status, 'sent');

  const refused = await card(path, { owner_endpoint_id: 'ep_a' }, 'b');
  const acked = await call('a', 'POST', `${path}/inbox/${refused.wakes[0].inbox_item_id ?? refused.wakes[0].wake_id}/ack`, {});
  assert.equal(acked.status, 200, JSON.stringify(acked.body));
  const itemId = (await call('a', 'GET', `${path}/inbox?include_acked=true`)).body.items.find((item) => item.wake_id === refused.wakes[0].wake_id).inbox_item_id;
  assert.ok(itemId);
  assert.deepEqual(code(await call('op', 'POST', `${path}/wakes/${refused.wakes[0].wake_id}/redeliver`, {})), [409, 'WAKE_ACKED']);
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM board_wakes WHERE redelivered_from = $1`, [refused.wakes[0].wake_id]);
  assert.equal(rows[0].n, 0);
});

test('redelivery refuses when notify settings skip the original trigger', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  const sent = await card(path, { owner_endpoint_id: 'ep_a' }, 'op');
  const wakeId = sent.wakes[0].wake_id;
  await pool.query(`UPDATE board_wakes SET status = 'failed', reason = 'dispatch_error', created_at = $2 WHERE wake_id = $1`, [wakeId, new Date(clock.getTime() - 31 * 60_000)]);
  const notifyConfig = {
    endpoints: new Map([['ep_a', { channel: 'bridge', events: ['mention'], email: null }]]),
    kanbanBoards: new Set(),
  };
  const quiet = { info() {}, warn() {}, error() {} };
  const extra = createRelayServer({
    registry: new Map(), repository, humanSigner, now: () => clock, logger: quiet,
    authenticate: async (request) => PRINCIPALS[request.headers.authorization?.slice(7)] ?? null,
    notifyConfig,
  });
  const extraUrl = await listen(extra);
  try {
    const res = await fetch(`${extraUrl}/v1/boards${path}/wakes/${wakeId}/redeliver`, {
      method: 'POST', headers: { authorization: 'Bearer op', 'content-type': 'application/json' }, body: '{}',
    });
    const body = await res.json();
    assert.deepEqual([res.status, body.code], [409, 'NOTIFY_TRIGGER_DISABLED']);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM board_wakes WHERE card_id = $1`, [sent.card.card_id]);
    assert.equal(rows[0].n, 1);
    await pool.query(`UPDATE endpoints SET status = 'suspended' WHERE endpoint_id = 'ep_a'`);
    const gone = await fetch(`${extraUrl}/v1/boards${path}/wakes/${wakeId}/redeliver`, {
      method: 'POST', headers: { authorization: 'Bearer op', 'content-type': 'application/json' }, body: '{}',
    });
    const goneBody = await gone.json();
    assert.deepEqual([gone.status, goneBody.code], [409, 'TARGET_NOT_BOARD_MEMBER']);
  } finally {
    await pool.query(`UPDATE endpoints SET status = 'active' WHERE endpoint_id = 'ep_a'`);
    extra.close();
  }
});

test('the owner wake list pages with a wake id cursor', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  const other = await board({ members: [['ep_a', false]] });
  const made = await card(path, { title: 'Paged' }, 'op');
  const foreign = await card(other, { owner_endpoint_id: 'ep_a' }, 'op');
  const boardId = path.slice(1);
  const cardId = made.card.card_id;
  const same = new Date('2026-05-01T00:00:00.000Z');
  const newer = new Date('2026-05-02T00:00:00.000Z');
  const ids = [`bwake_${'a'.repeat(32)}`, `bwake_${'b'.repeat(32)}`, `bwake_${'c'.repeat(32)}`];
  const stamps = [same, same, newer];
  for (let i = 0; i < ids.length; i += 1) {
    await pool.query(
      `INSERT INTO board_wakes (wake_id, board_id, card_id, actor_endpoint_id, actor_kind, target_endpoint_id, trigger, channel, status, created_at)
       VALUES ($1, $2, $3, 'ep_op', 'human', 'ep_a', 'mention', 'bridge', 'sent', $4)`,
      [ids[i], boardId, cardId, stamps[i]],
    );
  }
  const first = await call('op', 'GET', `${path}/wakes?limit=1`);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body.wakes.map((wake) => wake.wake_id), [ids[2]]);
  assert.equal(first.body.has_more, true);
  assert.equal(first.body.next_before, ids[2]);
  const second = await call('op', 'GET', `${path}/wakes?limit=1&before=${first.body.next_before}`);
  assert.deepEqual(second.body.wakes.map((wake) => wake.wake_id), [ids[1]]);
  assert.equal(second.body.has_more, true);
  assert.equal(second.body.next_before, ids[1]);
  const third = await call('op', 'GET', `${path}/wakes?limit=1&before=${second.body.next_before}`);
  assert.deepEqual(third.body.wakes.map((wake) => wake.wake_id), [ids[0]]);
  assert.equal(third.body.has_more, false);
  assert.equal(third.body.next_before, null);
  const tie = await call('op', 'GET', `${path}/wakes?limit=2&before=${ids[2]}`);
  assert.deepEqual(tie.body.wakes.map((wake) => wake.wake_id), [ids[1], ids[0]]);
  assert.equal(tie.body.has_more, false);
  assert.deepEqual(code(await call('op', 'GET', `${path}/wakes?before=not-a-wake`)), [400, 'INVALID_REQUEST']);
  assert.deepEqual(code(await call('op', 'GET', `${path}/wakes?before=bwake_${'0'.repeat(32)}`)), [400, 'INVALID_REQUEST']);
  assert.deepEqual(code(await call('op', 'GET', `${path}/wakes?before=${foreign.wakes[0].wake_id}`)), [400, 'INVALID_REQUEST']);
});

test('redeliver still counts against the board call limit', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  const assigned = await card(path, { owner_endpoint_id: 'ep_a' }, 'op');
  const minute = new Date(Math.floor(clock.getTime() / 60_000) * 60_000).toISOString();
  for (let i = 0; i < BOARD_CALLS_PER_MINUTE.human; i += 1) await repository.reserveRateLimit('board_api', 'ep_op', minute, BOARD_CALLS_PER_MINUTE.human);
  assert.deepEqual(code(await call('op', 'POST', `${path}/wakes/${assigned.wakes[0].wake_id}/redeliver`, {})), [429, 'RATE_LIMITED']);
});

test('a skipped notify trigger still writes an inbox item and no wake', { skip }, async () => {
  const notifyConfig = {
    endpoints: new Map([['ep_a', { channel: 'bridge', events: ['mention'], email: null }]]),
    kanbanBoards: new Set(),
  };
  const quiet = { info() {}, warn() {}, error() {} };
  const extra = createRelayServer({
    registry: new Map(), repository, humanSigner, now: () => clock, logger: quiet,
    authenticate: async (request) => PRINCIPALS[request.headers.authorization?.slice(7)] ?? null,
    notifyConfig,
  });
  const extraUrl = await listen(extra);
  const callExtra = async (who, method, path, body) => {
    const res = await fetch(`${extraUrl}/v1/boards${path}`, {
      method, headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  try {
    const made = await callExtra('op', 'POST', '', { name: `Skip ${key()}`, room_id: ROOM });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const path = `/${made.body.board.board_id}`;
    assert.equal((await callExtra('op', 'POST', `${path}/members`, { endpoint_id: 'ep_a', may_wake: false })).status, 200);
    const assigned = await callExtra('op', 'POST', `${path}/cards`, { title: 'Skipped assign', owner_endpoint_id: 'ep_a', idempotency_key: key() });
    assert.equal(assigned.status, 201, JSON.stringify(assigned.body));
    assert.deepEqual(assigned.body.wakes, []);
    const { rows: wakes } = await pool.query(`SELECT count(*)::int AS n FROM board_wakes WHERE card_id = $1`, [assigned.body.card.card_id]);
    assert.equal(wakes[0].n, 0);
    const mention = await callExtra('op', 'POST', `${path}/cards/${assigned.body.card.card_id}/comments`, { body: 'ping', mentions: ['ep_a'] });
    assert.equal(mention.status, 201, JSON.stringify(mention.body));
    assert.equal(mention.body.wakes.length, 1);
    const inbox = await call('a', 'GET', `${path}/inbox`);
    assert.equal(inbox.body.items.length, 2);
    const assignment = inbox.body.items.find((item) => item.reason === 'assignment');
    const mentioned = inbox.body.items.find((item) => item.reason === 'mention');
    assert.equal(assignment.wake_id, null);
    assert.equal(assignment.card_id, assigned.body.card.card_id);
    assert.equal(mentioned.wake_id, mention.body.wakes[0].wake_id);
    const receipts = (await call('a', 'GET', `${path}/cards/${assigned.body.card.card_id}`)).body.inbox_receipts;
    assert.ok(receipts.some((row) => row.reason === 'assignment' && row.wake_id === null && row.target_endpoint_id === 'ep_a'));
  } finally {
    extra.close();
  }
});

test('ack-through clamps to existing items and rejects an unsafe seq', { skip }, async () => {
  const empty = await board({ members: [['ep_a', false]] });
  const none = await call('a', 'POST', `${empty}/inbox/ack-through`, { seq: 5 });
  assert.equal(none.status, 200, JSON.stringify(none.body));
  assert.equal(none.body.acked_count, 0);
  assert.deepEqual(none.body.read_position, { last_acked_seq: 0, updated_at: null });

  const path = await board({ members: [['ep_a', false]] });
  await card(path, { owner_endpoint_id: 'ep_a' }, 'op');
  await card(path, { owner_endpoint_id: 'ep_a' }, 'op');
  const items = (await call('a', 'GET', `${path}/inbox`)).body.items;
  assert.equal(items.length, 2);
  if (items[0].seq > 1) {
    const early = await call('a', 'POST', `${path}/inbox/ack-through`, { seq: items[0].seq - 1 });
    assert.equal(early.body.acked_count, 0);
    assert.equal(early.body.read_position.last_acked_seq, 0);
  }
  const future = await call('a', 'POST', `${path}/inbox/ack-through`, { seq: items[1].seq + 1000 });
  assert.equal(future.status, 200, JSON.stringify(future.body));
  assert.equal(future.body.acked_count, 2);
  assert.equal(future.body.read_position.last_acked_seq, items[1].seq);
  const boardId = path.slice(1);
  const { rows } = await pool.query(`SELECT last_acked_seq FROM board_read_positions WHERE board_id = $1 AND endpoint_id = 'ep_a'`, [boardId]);
  assert.equal(Number(rows[0].last_acked_seq), items[1].seq);

  assert.deepEqual(code(await call('a', 'POST', `${path}/inbox/ack-through`, { seq: Number.MAX_SAFE_INTEGER + 1 })), [400, 'INVALID_INPUT']);
  const { rows: after } = await pool.query(`SELECT last_acked_seq FROM board_read_positions WHERE board_id = $1 AND endpoint_id = 'ep_a'`, [boardId]);
  assert.equal(Number(after[0].last_acked_seq), items[1].seq);
});

test('inbox pages with after_seq', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  await card(path, { owner_endpoint_id: 'ep_a', title: 'One' }, 'op');
  await card(path, { owner_endpoint_id: 'ep_a', title: 'Two' }, 'op');
  await card(path, { owner_endpoint_id: 'ep_a', title: 'Three' }, 'op');
  const first = await call('a', 'GET', `${path}/inbox?limit=2`);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.items.length, 2);
  assert.equal(first.body.has_more, true);
  assert.equal(first.body.next_after_seq, first.body.items[1].seq);
  const second = await call('a', 'GET', `${path}/inbox?limit=2&after_seq=${first.body.next_after_seq}`);
  assert.equal(second.body.items.length, 1);
  assert.equal(second.body.has_more, false);
  assert.equal(second.body.next_after_seq, null);
  assert.deepEqual(second.body.items.map((item) => item.card_title), ['Three']);
  assert.deepEqual([...first.body.items, ...second.body.items].map((item) => item.seq), [...first.body.items, ...second.body.items].map((item) => item.seq).sort((a, b) => a - b));
});

test('card inbox receipts stop at 50 and say when more exist', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  const made = await card(path, {}, 'op');
  const boardId = path.slice(1);
  const cardId = made.card.card_id;
  for (let n = 0; n < 51; n += 1) {
    await pool.query(
      `INSERT INTO board_inbox_items (inbox_item_id, board_id, card_id, target_endpoint_id, actor_endpoint_id, reason, created_at)
       VALUES ($1, $2, $3, 'ep_a', 'ep_op', 'mention', NOW())`,
      [`binb_${crypto.randomBytes(16).toString('hex')}`, boardId, cardId],
    );
  }
  const detail = await call('a', 'GET', made.path);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.inbox_receipts.length, 50);
  assert.equal(detail.body.inbox_receipts_truncated, true);
  const seqs = detail.body.inbox_receipts.map((row) => row.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  const { rows } = await pool.query(`SELECT max(seq) AS max_seq FROM board_inbox_items WHERE card_id = $1`, [cardId]);
  assert.ok(seqs.at(-1) < Number(rows[0].max_seq));
});

test('a human lists and acks an item addressed to their other endpoint', { skip }, async () => {
  const path = await board({ members: [['ep_guest', false]] });
  const made = await card(path, { owner_endpoint_id: 'ep_guest' }, 'op');
  const listed = await call('guest2', 'GET', `${path}/inbox`);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.items.length, 1);
  assert.equal(listed.body.items[0].target_endpoint_id, 'ep_guest');
  // Naming one of your endpoints, this one or another, narrows the list to it.
  assert.equal((await call('guest2', 'GET', `${path}/inbox?endpoint_id=ep_guest2`)).body.items.length, 0);
  const sibling = await call('guest2', 'GET', `${path}/inbox?endpoint_id=ep_guest`);
  assert.equal(sibling.status, 200, JSON.stringify(sibling.body));
  assert.equal(sibling.body.items.length, 1);
  assert.deepEqual(code(await call('guest2', 'GET', `${path}/inbox?endpoint_id=ep_op`)), [403, 'FORBIDDEN']);
  assert.equal(listed.body.items[0].card_id, made.card.card_id);
  const acked = await call('guest2', 'POST', `${path}/inbox/${listed.body.items[0].inbox_item_id}/ack`, {});
  assert.equal(acked.status, 200, JSON.stringify(acked.body));
  assert.equal(acked.body.item.acked_by_endpoint_id, 'ep_guest2');
  assert.equal(acked.body.read_position.last_acked_seq, listed.body.items[0].seq);
  assert.equal((await call('guest2', 'GET', `${path}/inbox`)).body.items.length, 0);
  assert.equal((await call('guest', 'GET', `${path}/inbox`)).body.items.length, 0);

  const again = await card(path, { owner_endpoint_id: 'ep_guest' }, 'op');
  const unread = await call('guest2', 'GET', `${path}/inbox`);
  assert.equal(unread.body.items[0].card_id, again.card.card_id);
  const through = await call('guest2', 'POST', `${path}/inbox/ack-through`, { seq: unread.body.items[0].seq });
  assert.equal(through.status, 200, JSON.stringify(through.body));
  assert.equal(through.body.acked_count, 1);
  assert.equal((await call('guest', 'GET', `${path}/inbox`)).body.items.length, 0);
});

test('deleting a board that has inbox items succeeds', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  await card(path, { owner_endpoint_id: 'ep_a' }, 'op');
  assert.equal((await call('a', 'GET', `${path}/inbox`)).body.items.length, 1);
  assert.equal((await call('op', 'DELETE', path)).status, 200);
  assert.deepEqual(code(await call('op', 'GET', path)), [404, 'BOARD_NOT_FOUND']);
  assert.deepEqual(code(await call('a', 'GET', `${path}/inbox`)), [404, 'BOARD_NOT_FOUND']);
});

test('056 backfill copies assignment and mention wakes once', { skip }, async () => {
  const path = await board({ members: [['ep_a', false], ['ep_b', false]] });
  const made = await card(path, {}, 'op');
  const boardId = path.slice(1);
  const cardId = made.card.card_id;
  const createdAt = new Date('2026-06-01T00:00:00.000Z');
  const seeded = [
    { id: `bwake_${crypto.randomBytes(16).toString('hex')}`, target: 'ep_a', actor: 'ep_op', actorKind: 'human', trigger: 'assignment' },
    { id: `bwake_${crypto.randomBytes(16).toString('hex')}`, target: 'ep_b', actor: 'ep_a', actorKind: 'agent', trigger: 'mention' },
  ];
  for (const wake of seeded) {
    await pool.query(
      `INSERT INTO board_wakes (wake_id, board_id, card_id, actor_endpoint_id, actor_kind, target_endpoint_id, trigger, channel, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'bridge', 'sent', $8)`,
      [wake.id, boardId, cardId, wake.actor, wake.actorKind, wake.target, wake.trigger, createdAt],
    );
  }
  const migration = fs.readFileSync(new URL('../../migrations/056_board_inbox.sql', import.meta.url), 'utf8');
  const backfill = migration.slice(migration.indexOf('INSERT INTO board_inbox_items'));
  await pool.query(backfill);
  await pool.query(backfill);
  const ids = seeded.map((wake) => wake.id);
  const { rows } = await pool.query(`SELECT * FROM board_inbox_items WHERE wake_id = ANY($1::text[]) ORDER BY reason`, [ids]);
  assert.equal(rows.length, 2);
  for (const wake of seeded) {
    const row = rows.find((item) => item.wake_id === wake.id);
    assert.equal(row.inbox_item_id, `binb_${crypto.createHash('md5').update(wake.id).digest('hex')}`);
    assert.equal(row.board_id, boardId);
    assert.equal(row.card_id, cardId);
    assert.equal(row.target_endpoint_id, wake.target);
    assert.equal(row.actor_endpoint_id, wake.actor);
    assert.equal(row.reason, wake.trigger);
    assert.equal(row.comment_id, null);
    assert.equal(new Date(row.created_at).toISOString(), createdAt.toISOString());
  }
});

function wakeId() {
  return `bwake_${crypto.randomBytes(16).toString('hex')}`;
}

async function insertWake(boardId, cardId, { target = 'ep_a', status = 'refused', reason = 'not_allowlisted', createdAt = clock, claimedAt = null } = {}) {
  const id = wakeId();
  await pool.query(
    `INSERT INTO board_wakes (wake_id, board_id, card_id, actor_endpoint_id, actor_kind, target_endpoint_id, trigger, channel, status, reason, created_at, finished_at, dispatch_claimed_at)
     VALUES ($1, $2, $3, 'ep_op', 'human', $4, 'assignment', 'bridge', $5, $6, $7, CASE WHEN $5 = 'pending' THEN NULL ELSE $7::timestamptz END, $8)`,
    [id, boardId, cardId, target, status, reason, createdAt, claimedAt],
  );
  return id;
}

test('redelivery uses the caller stale_minutes cutoff', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  const sent = await card(path, { owner_endpoint_id: 'ep_a' }, 'op');
  const wakeId = sent.wakes[0].wake_id;
  const tenMinutesAgo = new Date(clock.getTime() - 10 * 60_000);
  await pool.query(`UPDATE board_wakes SET created_at = $2 WHERE wake_id = $1`, [wakeId, tenMinutesAgo]);

  const listed = await call('op', 'GET', `${path}/wakes?attention=true&stale_minutes=5`);
  assert.equal(listed.body.wakes.some((wake) => wake.wake_id === wakeId), true);
  assert.deepEqual(code(await call('op', 'POST', `${path}/wakes/${wakeId}/redeliver`, {})), [409, 'WAKE_NOT_ATTENTION']);
  assert.deepEqual(code(await call('op', 'POST', `${path}/wakes/${wakeId}/redeliver`, { stale_minutes: 15 })), [409, 'WAKE_NOT_ATTENTION']);
  for (const body of [{ stale_minutes: 0 }, { stale_minutes: 10081 }, { stale_minutes: 1.5 }, { stale_minutes: '5' }, { extra: true }]) {
    assert.deepEqual(code(await call('op', 'POST', `${path}/wakes/${wakeId}/redeliver`, body)), [400, 'INVALID_REQUEST'], JSON.stringify(body));
  }
  const again = await call('op', 'POST', `${path}/wakes/${wakeId}/redeliver`, { stale_minutes: 5 });
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.equal(again.body.wake.status, 'sent');
  assert.notEqual(again.body.wake.wake_id, wakeId);
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM board_wakes WHERE redelivered_from = $1`, [wakeId]);
  assert.equal(rows[0].n, 1);
});

test('attention omits an in-flight send and a target who is no longer an active agent, without breaking pages', { skip }, async () => {
  const path = await board({ members: [['ep_a', false], ['ep_b', false]] });
  const made = await card(path, { title: 'Paged attention' }, 'op');
  const boardId = path.slice(1);
  const cardId = made.card.card_id;
  const newest = new Date('2026-06-04T00:00:00.000Z');
  const middle = new Date('2026-06-03T00:00:00.000Z');
  const older = new Date('2026-06-02T00:00:00.000Z');
  const oldest = new Date('2026-06-01T00:00:00.000Z');
  const inFlight = await insertWake(boardId, cardId, { status: 'pending', reason: null, createdAt: newest, claimedAt: clock });
  const first = await insertWake(boardId, cardId, { createdAt: middle });
  const removed = await insertWake(boardId, cardId, { target: 'ep_b', createdAt: older });
  const last = await insertWake(boardId, cardId, { createdAt: oldest });
  assert.equal((await call('op', 'POST', `${path}/members/ep_b/remove`, {})).status, 200);

  const page = await call('op', 'GET', `${path}/wakes?attention=true&limit=1`);
  assert.equal(page.status, 200, JSON.stringify(page.body));
  assert.deepEqual(page.body.wakes.map((wake) => wake.wake_id), [first]);
  assert.equal(page.body.has_more, true);
  const next = await call('op', 'GET', `${path}/wakes?attention=true&limit=1&before=${page.body.next_before}`);
  assert.deepEqual(next.body.wakes.map((wake) => wake.wake_id), [last]);
  assert.equal(next.body.has_more, false);
  const attentionIds = new Set([...(page.body.wakes), ...(next.body.wakes)].map((wake) => wake.wake_id));
  assert.equal(attentionIds.has(inFlight), false);
  assert.equal(attentionIds.has(removed), false);

  const all = await call('op', 'GET', `${path}/wakes`);
  const held = all.body.wakes.find((wake) => wake.wake_id === inFlight);
  const gone = all.body.wakes.find((wake) => wake.wake_id === removed);
  assert.equal(held.attention_reason, null);
  assert.equal(held.status, 'pending');
  assert.equal(gone.attention_reason, 'refused');
  assert.equal(gone.status, 'refused');
});

test('an in-flight bridge dispatch refuses redelivery until it finishes', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  const boardId = path.slice(1);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  let calls = 0;
  const dispatchWake = async () => {
    calls += 1;
    markStarted();
    await gate;
    return { status: 'sent', messageId: 'msg_held' };
  };
  const created = directBoard('POST', `${path}/cards`, { title: 'Held', idempotency_key: key(), owner_endpoint_id: 'ep_a' }, dispatchWake);
  try {
    await Promise.race([
      started,
      new Promise((_, reject) => setTimeout(() => reject(new Error('dispatch did not start')), 5000)),
    ]);
    const { rows: pending } = await pool.query(
      `SELECT wake_id, dispatch_claimed_at FROM board_wakes WHERE board_id = $1 AND status = 'pending'`,
      [boardId],
    );
    assert.equal(pending.length, 1);
    assert.ok(pending[0].dispatch_claimed_at);
    const originalId = pending[0].wake_id;
    // The route clock and the database clock are not the same in this file.
    // Pin the lease to the route clock so attention still treats the send as live.
    await pool.query(`UPDATE board_wakes SET created_at = $2, dispatch_claimed_at = $3 WHERE wake_id = $1`, [originalId, new Date(clock.getTime() - 31 * 60_000), clock]);
    const { rows: cards } = await pool.query(`SELECT count(*)::int AS n FROM board_cards WHERE board_id = $1`, [boardId]);
    assert.equal(cards[0].n, 1);

    const blocked = await Promise.race([
      call('op', 'POST', `${path}/wakes/${originalId}/redeliver`, {}),
      new Promise((_, reject) => setTimeout(() => reject(new Error('redeliver timed out')), 5000)),
    ]);
    assert.deepEqual(code(blocked), [409, 'WAKE_DISPATCH_IN_FLIGHT']);
    assert.equal(calls, 1);
    const { rows: children } = await pool.query(`SELECT count(*)::int AS n FROM board_wakes WHERE redelivered_from = $1`, [originalId]);
    assert.equal(children[0].n, 0);
    const hidden = await call('op', 'GET', `${path}/wakes?attention=true&stale_minutes=1`);
    assert.equal(hidden.body.wakes.some((wake) => wake.wake_id === originalId), false);
    const visible = (await call('op', 'GET', `${path}/wakes`)).body.wakes.find((wake) => wake.wake_id === originalId);
    assert.equal(visible.attention_reason, null);

    release();
    const done = await created;
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.equal(done.body.wakes[0].status, 'sent');
    const { rows: after } = await pool.query(`SELECT status, dispatch_claimed_at FROM board_wakes WHERE wake_id = $1`, [originalId]);
    assert.equal(after[0].status, 'sent');
    assert.equal(after[0].dispatch_claimed_at, null);

    const again = await call('op', 'POST', `${path}/wakes/${originalId}/redeliver`, {});
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.equal(again.body.wake.status, 'sent');
    assert.equal(calls, 1);
    const { rows: sent } = await pool.query(`SELECT count(*)::int AS n FROM room_invocations WHERE trigger_message_id = $1`, [again.body.wake.message_id]);
    assert.equal(sent[0].n, 1);
  } finally {
    release();
    await created.catch(() => {});
  }
});

test('a claim error skips that wake, delivers the next, and keeps the card', { skip }, async () => {
  const path = await board({ members: [['ep_a', false], ['ep_b', false]] });
  const made = await card(path, {}, 'op');
  const errors = [];
  let claims = 0;
  const seen = [];
  const repo = Object.create(repository);
  repo.withTransaction = (work) => repository.withTransaction(async (client) => {
    const originalQuery = client.query;
    client.query = function query(sql, params) {
      if (typeof sql === 'string' && sql.includes('FOR UPDATE') && sql.includes('dispatch_claimed_at')) {
        claims += 1;
        if (claims === 1) throw Object.assign(new Error('claim down'), { code: 'CLAIM_DOWN' });
      }
      return originalQuery.call(client, sql, params);
    };
    try {
      return await work(client);
    } finally {
      client.query = originalQuery;
    }
  });
  const commented = await directBoard('POST', `${made.path}/comments`, {
    body: 'ping both', mentions: ['ep_a', 'ep_b'],
  }, async ({ wake }) => {
    seen.push(wake.target_endpoint_id);
    return { status: 'sent', messageId: `msg_${wake.target_endpoint_id}` };
  }, {
    repository: repo,
    logger: { info() {}, warn() {}, error(entry) { errors.push(entry); } },
  });
  assert.equal(commented.status, 201, JSON.stringify(commented.body));
  assert.deepEqual(seen, ['ep_b']);
  assert.equal(commented.body.wakes[0].target_endpoint_id, 'ep_a');
  assert.equal(commented.body.wakes[0].status, 'pending');
  assert.equal(commented.body.wakes[1].target_endpoint_id, 'ep_b');
  assert.equal(commented.body.wakes[1].status, 'sent');
  assert.equal(commented.body.wakes[1].reason, null);
  const { rows } = await pool.query(
    `SELECT wake_id, status, dispatch_claimed_at FROM board_wakes WHERE wake_id = ANY($1::text[])`,
    [[commented.body.wakes[0].wake_id, commented.body.wakes[1].wake_id]],
  );
  const byId = new Map(rows.map((row) => [row.wake_id, row]));
  assert.equal(byId.get(commented.body.wakes[0].wake_id).status, 'pending');
  assert.equal(byId.get(commented.body.wakes[0].wake_id).dispatch_claimed_at, null);
  assert.equal(byId.get(commented.body.wakes[1].wake_id).status, 'sent');
  assert.equal(byId.get(commented.body.wakes[1].wake_id).dispatch_claimed_at, null);
  const { rows: cards } = await pool.query(`SELECT count(*)::int AS n FROM board_cards WHERE card_id = $1`, [made.card.card_id]);
  assert.equal(cards[0].n, 1);
  assert.equal(errors.some((entry) => entry.event === 'board_wake_claim_failed' && entry.wake_id === commented.body.wakes[0].wake_id && entry.code === 'CLAIM_DOWN'), true);
});

test('a failed wake record still reports the dispatch and keeps the card', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  const errors = [];
  const repo = Object.create(repository);
  // The card write must use the real pool. Only the post-commit status write fails.
  repo.withTransaction = (work) => repository.withTransaction(work);
  repo.pool = {
    connect: (...args) => repository.pool.connect(...args),
    query(sql, params) {
      if (typeof sql === 'string' && sql.includes('finished_at') && sql.includes('SET status')) {
        throw Object.assign(new Error('record down'), { code: 'RECORD_DOWN' });
      }
      return repository.pool.query(sql, params);
    },
  };
  const made = await directBoard('POST', `${path}/cards`, {
    title: 'Reported', idempotency_key: key(), owner_endpoint_id: 'ep_a',
  }, async () => ({ status: 'sent', messageId: 'msg_kept' }), {
    repository: repo,
    logger: { info() {}, warn() {}, error(entry) { errors.push(entry); } },
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.wakes[0].status, 'sent');
  assert.equal(made.body.wakes[0].reason, null);
  const { rows } = await pool.query(
    `SELECT status, reason, message_id, dispatch_claimed_at FROM board_wakes WHERE wake_id = $1`,
    [made.body.wakes[0].wake_id],
  );
  assert.equal(rows[0].status, 'pending');
  assert.equal(rows[0].message_id, null);
  assert.ok(rows[0].dispatch_claimed_at);
  const { rows: cards } = await pool.query(`SELECT count(*)::int AS n FROM board_cards WHERE card_id = $1`, [made.body.card.card_id]);
  assert.equal(cards[0].n, 1);
  assert.equal(errors.some((entry) => entry.event === 'board_wake_record_failed' && entry.code === 'RECORD_DOWN'), true);
});

test('a failed bridge dispatch clears the claim and keeps the card', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  const made = await directBoard('POST', `${path}/cards`, {
    title: 'Kept', idempotency_key: key(), owner_endpoint_id: 'ep_a',
  }, async () => { throw Object.assign(new Error('down'), { code: 'BOOM' }); });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.wakes[0].status, 'failed');
  assert.equal(made.body.wakes[0].reason, 'dispatch_error');
  const { rows } = await pool.query(`SELECT status, reason, dispatch_claimed_at FROM board_wakes WHERE wake_id = $1`, [made.body.wakes[0].wake_id]);
  assert.deepEqual(rows[0], { status: 'failed', reason: 'dispatch_error', dispatch_claimed_at: null });
  const { rows: cards } = await pool.query(`SELECT count(*)::int AS n FROM board_cards WHERE card_id = $1`, [made.body.card.card_id]);
  assert.equal(cards[0].n, 1);
});

test('a replaced wake is not claimed, and an expired claim can be taken', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  const sent = await card(path, { owner_endpoint_id: 'ep_a' }, 'op');
  const originalId = sent.wakes[0].wake_id;
  await pool.query(`UPDATE board_wakes SET status = 'pending', finished_at = NULL, message_id = NULL WHERE wake_id = $1`, [originalId]);
  const child = wakeId();
  await pool.query(
    `INSERT INTO board_wakes (wake_id, board_id, card_id, actor_endpoint_id, actor_kind, target_endpoint_id, trigger, channel, status, created_at, redelivered_from)
     VALUES ($1, $2, $3, 'ep_op', 'human', 'ep_a', 'assignment', 'bridge', 'sent', $4, $5)`,
    [child, path.slice(1), sent.card.card_id, clock, originalId],
  );
  const replaced = await repository.withTransaction((client) => boardStore.claimBridgeDispatch(client, { wakeId: originalId, now: clock }));
  assert.equal(replaced, false);

  const fresh = await insertWake(path.slice(1), sent.card.card_id, {
    status: 'pending', reason: null, createdAt: new Date(clock.getTime() - 31 * 60_000), claimedAt: new Date(clock.getTime() - 60_000),
  });
  const held = await repository.withTransaction((client) => boardStore.claimBridgeDispatch(client, { wakeId: fresh, now: clock }));
  assert.equal(held, false);
  await pool.query(`UPDATE board_wakes SET dispatch_claimed_at = $2 WHERE wake_id = $1`, [fresh, new Date(clock.getTime() - 31 * 60_000)]);
  const taken = await repository.withTransaction((client) => boardStore.claimBridgeDispatch(client, { wakeId: fresh, now: clock }));
  assert.equal(taken, true);
  // The claim stamp is database time. This lease check uses the route clock.
  await pool.query(`UPDATE board_wakes SET dispatch_claimed_at = $2 WHERE wake_id = $1`, [fresh, clock]);
  const again = await call('op', 'POST', `${path}/wakes/${fresh}/redeliver`, {});
  assert.deepEqual(code(again), [409, 'WAKE_DISPATCH_IN_FLIGHT']);
  await pool.query(`UPDATE board_wakes SET dispatch_claimed_at = $2 WHERE wake_id = $1`, [fresh, new Date(clock.getTime() - 31 * 60_000)]);
  const recovered = await call('op', 'POST', `${path}/wakes/${fresh}/redeliver`, {});
  assert.equal(recovered.status, 201, JSON.stringify(recovered.body));
});

test('two simultaneous redeliveries create one replacement and dispatch it once', { skip }, async () => {
  const path = await board({ members: [['ep_a', false], ['ep_b', false]] });
  const refused = await card(path, { owner_endpoint_id: 'ep_a' }, 'b');
  const originalId = refused.wakes[0].wake_id;
  const [one, two] = await Promise.all([
    call('op', 'POST', `${path}/wakes/${originalId}/redeliver`, {}),
    call('op', 'POST', `${path}/wakes/${originalId}/redeliver`, {}),
  ]);
  assert.deepEqual([one.status, two.status].sort(), [200, 201]);
  assert.equal(one.body.wake.wake_id, two.body.wake.wake_id);
  assert.equal(one.body.original_wake_id, originalId);
  const replacement = one.body.wake.wake_id;
  const { rows: children } = await pool.query(`SELECT status, message_id FROM board_wakes WHERE wake_id = $1`, [replacement]);
  assert.equal(children.length, 1);
  const { rows: siblings } = await pool.query(`SELECT count(*)::int AS n FROM board_wakes WHERE redelivered_from = $1`, [originalId]);
  assert.equal(siblings[0].n, 1);
  assert.equal(children[0].status, 'sent');
  const { rows: messages } = await pool.query(`SELECT count(*)::int AS n FROM room_invocations WHERE trigger_message_id = $1`, [children[0].message_id]);
  assert.equal(messages[0].n, 1);
});

async function waitUntilBlockedBy(blockerPid) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [blockerPid]);
    if (rows[0].n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`no backend became blocked by pid ${blockerPid}`);
}

function isClaimLock(sql) {
  return typeof sql === 'string' && sql.includes('/* wake_dispatch_claim */');
}

// The claim statement is the only wait point. Restore the client query either way,
// and finish that statement before leaving so a rollback is not queued behind it.
function claimWaitsFor(repo, holder, pid, duringWait) {
  repo.withTransaction = (work) => repository.withTransaction(async (client) => {
    const original = client.query;
    client.query = async function query(sql, params) {
      if (!isClaimLock(sql)) return original.call(client, sql, params);
      client.query = original;
      await holder.query('BEGIN');
      await holder.query('SELECT wake_id FROM board_wakes WHERE wake_id = $1 FOR UPDATE', [params[0]]);
      const pending = original.call(client, sql, params);
      try {
        await waitUntilBlockedBy(pid);
        await duringWait(params[0]);
        await holder.query('COMMIT');
      } catch (error) {
        await holder.query('ROLLBACK').catch(() => {});
        await pending.catch(() => {});
        throw error;
      }
      return pending;
    };
    try {
      return await work(client);
    } finally {
      client.query = original;
    }
  });
}

test('a replacement committed while the claim waits is not dispatched', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  const holder = await pool.connect();
  try {
    const [{ pid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    const repo = Object.create(repository);
    let calls = 0;
    claimWaitsFor(repo, holder, pid, (originalId) => holder.query(
      `INSERT INTO board_wakes (wake_id, board_id, card_id, actor_endpoint_id, actor_kind, target_endpoint_id, trigger, channel, status, created_at, redelivered_from)
       SELECT $1, board_id, card_id, actor_endpoint_id, actor_kind, target_endpoint_id, trigger, channel, 'sent', created_at, wake_id
         FROM board_wakes WHERE wake_id = $2`,
      [wakeId(), originalId],
    ));
    const made = await directBoard('POST', `${path}/cards`, {
      title: 'Race', idempotency_key: key(), owner_endpoint_id: 'ep_a',
    }, async () => { calls += 1; return { status: 'sent', messageId: 'msg_race' }; }, { repository: repo });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(calls, 0);
    assert.equal(made.body.wakes[0].status, 'pending');
    const { rows } = await pool.query(`SELECT status, dispatch_claimed_at FROM board_wakes WHERE wake_id = $1`, [made.body.wakes[0].wake_id]);
    assert.equal(rows[0].status, 'pending');
    assert.equal(rows[0].dispatch_claimed_at, null);
    const { rows: children } = await pool.query(`SELECT count(*)::int AS n FROM board_wakes WHERE redelivered_from = $1`, [made.body.wakes[0].wake_id]);
    assert.equal(children[0].n, 1);
  } finally {
    await holder.query('ROLLBACK').catch(() => {});
    holder.release();
  }
});

test('a successful send whose status write fails keeps the claim, and redelivery does not send again', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  const errors = [];
  let calls = 0;
  const repo = Object.create(repository);
  repo.withTransaction = (work) => repository.withTransaction(work);
  repo.pool = {
    connect: (...args) => repository.pool.connect(...args),
    query(sql, params) {
      if (typeof sql === 'string' && sql.includes('finished_at') && sql.includes('SET status')) {
        throw Object.assign(new Error('record down'), { code: 'RECORD_DOWN' });
      }
      return repository.pool.query(sql, params);
    },
  };
  const dispatchWake = async () => { calls += 1; return { status: 'sent', messageId: 'msg_kept' }; };
  const made = await directBoard('POST', `${path}/cards`, {
    title: 'Kept claim', idempotency_key: key(), owner_endpoint_id: 'ep_a',
  }, dispatchWake, { repository: repo, logger: { info() {}, warn() {}, error(entry) { errors.push(entry); } } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const originalId = made.body.wakes[0].wake_id;
  assert.equal(calls, 1);
  const { rows: held } = await pool.query(`SELECT status, dispatch_claimed_at FROM board_wakes WHERE wake_id = $1`, [originalId]);
  assert.equal(held[0].status, 'pending');
  assert.ok(held[0].dispatch_claimed_at);
  // The surviving claim is database time. The route judges the lease on its own clock.
  await pool.query(`UPDATE board_wakes SET dispatch_claimed_at = $2 WHERE wake_id = $1`, [originalId, clock]);
  const blocked = await directBoard('POST', `${path}/wakes/${originalId}/redeliver`, {}, dispatchWake);
  assert.deepEqual(code(blocked), [409, 'WAKE_DISPATCH_IN_FLIGHT']);
  assert.equal(calls, 1);

  const expired = new Date(Math.min(clock.getTime(), Date.now()) - 31 * 60_000);
  await pool.query(`UPDATE board_wakes SET dispatch_claimed_at = $2, created_at = $2 WHERE wake_id = $1`, [originalId, expired]);
  const { rows: keys } = await pool.query(`SELECT key_id FROM endpoint_keys WHERE endpoint_id = 'ep_op' LIMIT 1`);
  const messageId = `msg_${crypto.randomUUID()}`;
  const idempotencyKey = `room:${ROOM}:board_wake:${originalId}`;
  await pool.query(
    `INSERT INTO envelopes (message_id, conversation_id, protocol, message_type, sender_endpoint_id, sender_owner_id, broadcast_scope, body,
                            idempotency_key, expires_at, created_at, signature_algorithm, signature_key_id, signature_value, canonical_bytes)
     VALUES ($1, $2, 'sigil/1', 'room.message', 'ep_op', $3, '{}', '{}', $4, NOW() + interval '1 hour', NOW(), 'Ed25519', $5, 'sig', '\\x00')`,
    [messageId, ROOM, OP, idempotencyKey, keys[0].key_id],
  );
  await pool.query(
    `INSERT INTO idempotency_keys (idempotency_key, endpoint_id, message_id, canonical_hash, created_at, expires_at)
     VALUES ($1, 'ep_op', $2, 'sha256:kept', NOW(), NOW() + interval '1 hour')`,
    [idempotencyKey, messageId],
  );
  const already = await directBoard('POST', `${path}/wakes/${originalId}/redeliver`, {}, dispatchWake);
  assert.deepEqual(code(already), [409, 'WAKE_ALREADY_SENT']);
  assert.equal(calls, 1);
  const { rows: marked } = await pool.query(`SELECT status, message_id FROM board_wakes WHERE wake_id = $1`, [originalId]);
  assert.equal(marked[0].status, 'sent');
  assert.equal(marked[0].message_id, messageId);
  const { rows: children } = await pool.query(`SELECT count(*)::int AS n FROM board_wakes WHERE redelivered_from = $1`, [originalId]);
  assert.equal(children[0].n, 0);
  const again = await directBoard('POST', `${path}/wakes/${originalId}/redeliver`, {}, dispatchWake);
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.notEqual(again.body.wake.wake_id, originalId);
  assert.equal(calls, 2);
  assert.equal(errors.some((entry) => entry.event === 'board_wake_record_failed' && entry.code === 'RECORD_DOWN'), true);
});

test('a dispatch held longer than the claim lease still blocks redelivery', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  let calls = 0;
  const dispatchWake = async () => {
    calls += 1;
    markStarted();
    await gate;
    return { status: 'sent', messageId: 'msg_slow' };
  };
  const created = directBoard('POST', `${path}/cards`, { title: 'Slow', idempotency_key: key(), owner_endpoint_id: 'ep_a' }, dispatchWake);
  try {
    await Promise.race([
      started,
      new Promise((_, reject) => setTimeout(() => reject(new Error('dispatch did not start')), 5000)),
    ]);
    const { rows: pending } = await pool.query(`SELECT wake_id FROM board_wakes WHERE board_id = $1 AND status = 'pending'`, [path.slice(1)]);
    assert.equal(pending.length, 1);
    const originalId = pending[0].wake_id;
    const expired = new Date(Math.min(clock.getTime(), Date.now()) - 31 * 60_000);
    await pool.query(`UPDATE board_wakes SET created_at = $2, dispatch_claimed_at = $2 WHERE wake_id = $1`, [originalId, expired]);
    const blocked = await Promise.race([
      call('op', 'POST', `${path}/wakes/${originalId}/redeliver`, {}),
      new Promise((_, reject) => setTimeout(() => reject(new Error('redeliver timed out')), 5000)),
    ]);
    assert.deepEqual(code(blocked), [409, 'WAKE_DISPATCH_IN_FLIGHT']);
    assert.equal(calls, 1);
    const { rows: children } = await pool.query(`SELECT count(*)::int AS n FROM board_wakes WHERE redelivered_from = $1`, [originalId]);
    assert.equal(children[0].n, 0);
  } finally {
    release();
    await created.catch(() => {});
  }
});

test('a bridge claim records the database time it is acquired', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  const sent = await card(path, { owner_endpoint_id: 'ep_a' }, 'op');
  const originalId = sent.wakes[0].wake_id;
  await pool.query(`UPDATE board_wakes SET status = 'pending', finished_at = NULL, message_id = NULL, dispatch_claimed_at = NULL WHERE wake_id = $1`, [originalId]);
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const claimed = await repository.withTransaction((client) => boardStore.claimBridgeDispatch(client, { wakeId: originalId, now: old }));
  assert.equal(claimed, true);
  const { rows } = await pool.query(`SELECT dispatch_claimed_at, clock_timestamp() AS db_now FROM board_wakes WHERE wake_id = $1`, [originalId]);
  const at = new Date(rows[0].dispatch_claimed_at).getTime();
  const dbNow = new Date(rows[0].db_now).getTime();
  assert.ok(Math.abs(at - dbNow) < 15_000, `${rows[0].dispatch_claimed_at} vs ${rows[0].db_now}`);
  assert.ok(Math.abs(at - old.getTime()) > 60 * 60 * 1000);
});

test('a target removed before the claim is not dispatched', { skip }, async () => {
  const path = await board({ members: [['ep_a', false]] });
  const boardId = path.slice(1);
  const holder = await pool.connect();
  let calls = 0;
  try {
    const [{ pid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    const repo = Object.create(repository);
    claimWaitsFor(repo, holder, pid, () => pool.query(
      `UPDATE board_members SET removed_at = NOW() WHERE board_id = $1 AND endpoint_id = 'ep_a' AND removed_at IS NULL`,
      [boardId],
    ));
    const made = await directBoard('POST', `${path}/cards`, {
      title: 'Removed', idempotency_key: key(), owner_endpoint_id: 'ep_a',
    }, async () => { calls += 1; return { status: 'sent', messageId: 'msg_removed' }; }, { repository: repo });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(calls, 0);
    assert.equal(made.body.wakes[0].status, 'refused');
    assert.equal(made.body.wakes[0].reason, 'target_not_board_member');
    const { rows } = await pool.query(`SELECT status, reason FROM board_wakes WHERE wake_id = $1`, [made.body.wakes[0].wake_id]);
    assert.deepEqual(rows[0], { status: 'refused', reason: 'target_not_board_member' });
    const { rows: cards } = await pool.query(`SELECT count(*)::int AS n FROM board_cards WHERE card_id = $1`, [made.body.card.card_id]);
    assert.equal(cards[0].n, 1);
  } finally {
    await holder.query('ROLLBACK').catch(() => {});
    holder.release();
  }
});
