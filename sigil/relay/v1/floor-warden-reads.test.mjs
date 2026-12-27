// Ingress read routes over a real loopback listener and the memory repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRelayServer } from './http-server.mjs';
import { createReplyIngress } from './reply-ingress.mjs';
import { createFloorWardenGate } from './floor-warden-gate.mjs';
import { createFloorWardenReadHandler } from './floor-warden-reads.mjs';
import { createReplyTokenMatcher, generateReplyToken } from './reply-token.mjs';
import { createAccessMatcher, createAccessVerifier, createIngressMatcher } from './access-identity.mjs';
import { createRoomHumanSigner } from './room-human-signer.mjs';
import { entryFromRegistryRow } from './trusted-endpoint.mjs';
import { createMemoryRepository } from '../../cli/memory-repository.mjs';
import { createIdentity } from '../../cli/identity.mjs';

const NOW = new Date('2026-12-21T12:00:00.000Z');
const BOT = 'ep_bot';
const OTHER = 'ep_other_bot';
const GLOBAL = `fwr_${crypto.randomBytes(32).toString('base64url')}`;
const withKeys = (row) => ({ ...row, keys: entryFromRegistryRow(row).keys });
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));

async function world(t, { perBotLimiter = async () => ({ allowed: true }), access = null } = {}) {
  const human = createIdentity({ ownerId: 'usr_op', endpointId: 'ep_web', kind: 'human' });
  const agent = (id) => withKeys({ owner_id: 'usr_op', status: 'active', kind: 'agent', key_id: `key_${id}`, public_key: crypto.generateKeyPairSync('ed25519').publicKey });
  const registry = new Map([
    ['ep_web', withKeys({ owner_id: 'usr_op', status: 'active', kind: 'human', key_id: human.key_id, public_key: crypto.createPublicKey(human.public_key_pem) })],
    [BOT, agent(BOT)], [OTHER, agent(OTHER)],
  ]);
  const repository = createMemoryRepository({ registry });
  const audits = [];
  const record = repository.recordAuditEvent.bind(repository);
  repository.recordAuditEvent = async (event) => { audits.push(event); return record(event); };
  const tokens = {};
  for (const [name, endpointId] of [['bot', BOT], ['other', OTHER]]) {
    await repository.insertFloorWardenBot({ bot_id: name, endpoint_id: endpointId, display_name: name, status: 'active', created_at: NOW });
    tokens[name] = await addToken(repository, name);
  }
  for (const [roomId, members] of [['room_1', [BOT, OTHER]], ['room_2', [OTHER]]]) {
    await repository.createRoom({ conversationId: roomId, workspaceId: 'ws_usr_op', name: roomId, createdByHumanId: 'usr_op', ownerEndpointId: 'ep_web', now: NOW });
    for (const endpointId of members) await repository.addRoomMember({ conversationId: roomId, endpointId, role: 'member', responseMode: 'mentions_only', addedByHumanId: 'usr_op', now: NOW });
  }
  const relay = createRelayServer({
    registry, repository, now: () => NOW, logger: { info() {}, warn() {}, error() {} }, humanSigner: createRoomHumanSigner({ identity: human, repository }),
    authenticate: async () => ({ endpoint_id: 'ep_web', owner_id: 'usr_op', human_id: 'usr_op' }),
  });
  const relayUrl = await listen(relay);
  const logs = [];
  const log = (...args) => { logs.push(args); };
  const match = createReplyTokenMatcher({ repository, now: () => NOW, allowGlobal: true, globalTokens: { matches: (bearer) => bearer === GLOBAL } });
  const ingress = createReplyIngress({
    match: access ? createIngressMatcher({ replyToken: match, access }) : match, repository, perBotLimiter, now: () => NOW, logger: { warn: log, error: log },
    gate: async () => { throw new Error('a read reached the reply gate'); },
    readGate: createFloorWardenGate({ match, handler: createFloorWardenReadHandler({ repository }), distinguishEndpointPrincipal: false, logger: { error: log } }),
  });
  const ingressUrl = await listen(ingress.server);
  t.after(() => { relay.close(); ingress.server.close(); });

  const say = async (text, { roomId = 'room_1', ...extra } = {}) => {
    const res = await fetch(`${relayUrl}/v1/rooms/${roomId}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, idempotency_key: crypto.randomUUID(), ...extra }) });
    assert.equal(res.status, 201);
    return (await res.json()).message_id;
  };
  const invoke = async (endpointId, options = {}) => {
    const trigger = await say(options.text ?? 'please answer', { mentions: [endpointId], ...options });
    const [row] = await repository.listRoomInvocations(options.roomId ?? 'room_1', { endpointId, status: 'running' });
    assert.equal(row.trigger_message_id, trigger);
    return row;
  };
  const get = async (path, token = tokens.bot, init = {}) => {
    const res = await fetch(ingressUrl + path, { ...init, headers: token ? { authorization: `Bearer ${token}` } : {} });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  return { repository, registry, audits, logs, tokens, relayUrl, ingressUrl, say, invoke, get };
}

async function addToken(repository, botId, extra = {}) {
  const issued = generateReplyToken();
  await repository.insertReplyToken({ tokenId: issued.tokenId, botId, tokenSha256: issued.sha256, status: 'active', createdAt: NOW, expiresAt: null, ...extra });
  return issued.token;
}

const statePath = (row, roomId = row.room_id) => `/v1/rooms/${roomId}/invocations/${row.invocation_id}`;
const threadPath = (row, roomId) => `${statePath(row, roomId)}/thread`;
const codes = ({ status, body }) => [status, body.code];

test('state of a running invocation: exact fields, turns left, no internal ids', async (t) => {
  const w = await world(t);
  const row = await w.invoke(BOT);
  const res = await w.get(statePath(row));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const { request_id: requestId, ...body } = res.body;
  assert.equal(typeof requestId, 'string');
  assert.deepEqual(body, {
    invocation: {
      invocation_id: row.invocation_id, room_id: 'room_1', endpoint_id: BOT, trigger_message_id: row.trigger_message_id, thread_root_id: row.trigger_message_id,
      decided_by: 'mention', status: 'running', reason: null, reply_message_id: null, created_at: row.created_at, started_at: row.started_at, finished_at: null,
    },
    limits: { max_agent_turns: 6, agent_turns_left: 5 },
  });
});

test('thread: whole trigger, root, only this thread, clipped text, sender kinds', async (t) => {
  const w = await world(t);
  const root = await w.say('root text');
  const long = await w.say('y'.repeat(5000), { thread_root_id: root });
  await w.say('another thread');
  const row = await w.invoke(BOT, { text: 'x'.repeat(5000), thread_root_id: root });
  const res = await w.get(threadPath(row));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.room, { id: 'room_1', name: 'room_1' });
  assert.deepEqual([res.body.trigger.message_id, res.body.trigger.text.length, res.body.trigger.text_truncated], [row.trigger_message_id, 5000, false]);
  assert.equal(res.body.trigger.sender.kind, 'human');
  assert.equal(res.body.thread_root.text, 'root text');
  assert.deepEqual(res.body.messages.map((m) => [m.message_id, m.text.length, m.text_truncated]), [[long, 4000, true]]);
  assert.equal(res.body.messages_truncated, false);
  assert.ok(res.body.untrusted_fields.includes('messages[].text'));
  assert.equal(JSON.stringify(res.body).includes('usr_op'), false, 'no human id');
});

test('thread: attachment references, never bytes', async (t) => {
  const w = await world(t);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('FILEBYTES')]);
  const upload = async () => {
    const res = await fetch(`${w.relayUrl}/v1/rooms/room_1/attachments`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: png });
    assert.equal(res.status, 201);
    const { attachment_id, media_type, bytes, sha256 } = await res.json();
    return { attachment_id, media_type, bytes, sha256 };
  };
  const first = await upload();
  const second = await upload();
  const root = await w.say('', { attachments: [first] });
  const row = await w.invoke(BOT, { thread_root_id: root, attachments: [second] });
  const { body } = await w.get(threadPath(row));
  assert.deepEqual(body.thread_root.attachments, [first]);
  assert.deepEqual(body.trigger.attachments, [second]);
  assert.equal(JSON.stringify(body).includes('FILEBYTES'), false);
});

test('thread is bounded to the newest 20 messages, oldest first', async (t) => {
  const w = await world(t);
  const root = await w.say('root');
  for (let i = 1; i <= 21; i += 1) await w.say(`m${i}`, { thread_root_id: root });
  const row = await w.invoke(BOT, { thread_root_id: root });
  const { body } = await w.get(threadPath(row));
  assert.deepEqual(body.messages.map((m) => m.text), Array.from({ length: 20 }, (_, i) => `m${i + 2}`));
  assert.equal(body.messages_truncated, true);
  assert.equal(body.thread_root.text, 'root');
});

test('a trigger that starts the thread has a null thread_root', async (t) => {
  const w = await world(t);
  const { body } = await w.get(threadPath(await w.invoke(BOT)));
  assert.equal(body.thread_root, null);
  assert.deepEqual(body.messages, []);
});

test('a finished invocation still reports its state, and its thread is refused', async (t) => {
  const w = await world(t);
  for (const [status, reason] of [['failed', 'REPLY_TIMEOUT'], ['cancelled', 'stopped'], ['completed', null]]) {
    const row = await w.invoke(BOT);
    await w.repository.finishInvocation(row.invocation_id, { status, reason, now: NOW });
    const state = await w.get(statePath(row));
    assert.deepEqual([state.status, state.body.invocation.status, state.body.invocation.reason], [200, status, reason]);
    const thread = await w.get(threadPath(row));
    assert.deepEqual(codes(thread), [403, 'ROOM_NOT_INVOKED']);
    assert.equal(JSON.stringify(thread.body).includes('please answer'), false);
  }
});

test('unknown, revoked, expired, canary, global and missing tokens all get 401', async (t) => {
  const w = await world(t);
  const row = await w.invoke(BOT);
  const refused = {
    unknown: generateReplyToken().token,
    revoked: await addToken(w.repository, 'bot', { status: 'revoked' }),
    expired: await addToken(w.repository, 'bot', { status: 'retired', expiresAt: new Date(NOW.getTime() - 1) }),
    canary: await addToken(w.repository, 'bot', { status: 'canary' }),
    global: GLOBAL,
    missing: null,
  };
  for (const [name, token] of Object.entries(refused)) {
    for (const path of [statePath(row), threadPath(row)]) assert.deepEqual(codes(await w.get(path, token)), [401, 'UNAUTHENTICATED'], name);
  }
  assert.equal(w.audits.filter((event) => event.eventType === 'ingress.canary_used').length, 2);
});

test('other rooms and other agents are indistinguishable from missing ones', async (t) => {
  const w = await world(t);
  const elsewhere = await w.invoke(OTHER, { roomId: 'room_2' });
  const sameRoom = await w.invoke(OTHER);
  const mine = await w.invoke(BOT);
  const answer = async (path) => { const { request_id: _id, ...body } = (await w.get(path)).body; return body; };
  for (const path of [statePath, threadPath]) {
    assert.deepEqual(codes(await w.get(path(elsewhere))), [404, 'ROOM_NOT_FOUND']);
    assert.deepEqual(await answer(path(elsewhere)), await answer(path(elsewhere, 'room_missing')));
    assert.deepEqual(codes(await w.get(path(sameRoom))), [404, 'INVOCATION_NOT_FOUND']);
    assert.deepEqual(await answer(path(sameRoom)), await answer(path({ ...sameRoom, invocation_id: 'inv_missing' })));
    // The bot's own invocation, named under a room it does not belong to.
    assert.deepEqual(codes(await w.get(path(mine, 'room_2'))), [404, 'ROOM_NOT_FOUND']);
    assert.equal((await w.get(path(sameRoom), w.tokens.other)).status, 200);
  }
});

test('leaving the room, a revoked endpoint and a disabled bot end access', async (t) => {
  const w = await world(t);
  const row = await w.invoke(BOT);
  const original = w.registry.get(BOT);
  w.registry.set(BOT, { ...original, status: 'revoked' });
  assert.deepEqual(codes(await w.get(threadPath(row))), [403, 'ENDPOINT_REVOKED']);
  w.registry.set(BOT, original);
  const member = w.repository.lookupRoomMember;
  w.repository.lookupRoomMember = async () => null;
  assert.deepEqual(codes(await w.get(statePath(row))), [404, 'ROOM_NOT_FOUND']);
  w.repository.lookupRoomMember = member;
  w.repository.lookupFloorWardenBot = async () => ({ bot_id: 'bot', endpoint_id: BOT, status: 'disabled' });
  assert.deepEqual(codes(await w.get(statePath(row))), [403, 'BOT_NOT_ON_ROSTER']);
});

test('only the two exact GET paths exist', async (t) => {
  const w = await world(t);
  const row = await w.invoke(BOT);
  for (const [path, method] of [
    ['/v1/rooms', 'GET'], ['/v1/rooms/room_1', 'GET'], ['/v1/rooms/room_1/messages', 'GET'], ['/v1/rooms/room_1/invocations', 'GET'], ['/v1/rooms/room_1/replies', 'GET'],
    [`${threadPath(row)}/`, 'GET'], [`${threadPath(row)}/x`, 'GET'], ['/v1/rooms/room_1/invocations/a%2fb', 'GET'], ['/v1/rooms/room_1/invocations/%2e%2e/thread', 'GET'],
    [statePath(row), 'POST'], [threadPath(row), 'DELETE'],
  ]) assert.deepEqual(codes(await w.get(path, w.tokens.bot, { method })), [404, 'NOT_FOUND'], `${method} ${path}`);
  assert.deepEqual(codes(await w.get('/v1/rooms/room_1/invocations/%zz')), [400, 'INVALID_REQUEST']);
});

test('reads use the per-bot rate limit', async (t) => {
  const seen = [];
  const w = await world(t, { perBotLimiter: async ({ botId }) => { seen.push(botId); return { allowed: false }; } });
  const res = await w.get(statePath(await w.invoke(BOT)));
  assert.deepEqual([...codes(res), res.headers.get('retry-after'), seen], [429, 'RATE_LIMITED', '60', ['bot']]);
});

test('every read is audited without text or token, and a database fault is a 503', async (t) => {
  const w = await world(t);
  const row = await w.invoke(BOT, { text: 'secret plan' });
  await w.get(threadPath(row));
  await w.get(statePath(row, 'room_2'));
  w.repository.lookupRoomInvocation = async () => { throw new Error('secret plan'); };
  assert.deepEqual(codes(await w.get(statePath(row))), [503, 'DATABASE_UNAVAILABLE']);
  const reads = w.audits.filter((event) => event.eventType === 'room.floor_warden_read');
  assert.deepEqual(reads.map((e) => [e.subjectId, e.conversationId, e.objectId, e.payload.view, e.outcome, e.reason]), [
    ['bot', 'room_1', row.invocation_id, 'thread', 'accepted', null],
    ['bot', null, row.invocation_id, 'state', 'refused', 'ROOM_NOT_FOUND'],
    ['bot', 'room_1', row.invocation_id, 'state', 'refused', 'DATABASE_UNAVAILABLE'],
  ]);
  const written = JSON.stringify([reads, w.logs]);
  assert.equal(written.includes('secret plan') || written.includes(w.tokens.bot), false);
});

// A bot whose host can send only its Cloudflare Access service token.
const ACCESS_TEAM = 'https://acme.cloudflareaccess.com';
const ACCESS_AUD = 'c'.repeat(64);
const accessKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
function accessAssertion(commonName, claims = {}) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const head = part({ alg: 'RS256', kid: 'k1' });
  const body = part({ type: 'app', aud: [ACCESS_AUD], iss: ACCESS_TEAM, exp: Math.floor(NOW.getTime() / 1000) + 600, sub: '', common_name: commonName, ...claims });
  return `${head}.${body}.${crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), accessKey.privateKey).toString('base64url')}`;
}
const accessMatcher = () => createAccessMatcher({
  bots: new Map([['client-bot.access', 'bot'], ['client-other.access', 'other']]),
  verify: createAccessVerifier({
    teamDomain: ACCESS_TEAM, audience: ACCESS_AUD, now: () => NOW,
    jwksCache: { getKey: async (url, kid) => (url === `${ACCESS_TEAM}/cdn-cgi/access/certs` && kid === 'k1' ? { ...accessKey.publicKey.export({ format: 'jwk' }), kid } : null) },
  }),
});

test('an Access assertion alone reads as its bot, with the same limit and audit rows', async (t) => {
  const seen = [];
  const w = await world(t, { access: accessMatcher(), perBotLimiter: async ({ botId }) => { seen.push(botId); return { allowed: true }; } });
  const row = await w.invoke(BOT, { text: 'secret plan' });
  const read = async (path, assertion) => {
    const res = await fetch(`${w.ingressUrl}${path}`, { headers: assertion ? { 'cf-access-jwt-assertion': assertion } : {} });
    return { status: res.status, body: await res.json() };
  };
  const thread = await read(threadPath(row), accessAssertion('client-bot.access'));
  assert.equal(thread.status, 200, JSON.stringify(thread.body));
  assert.equal(thread.body.invocation.invocation_id, row.invocation_id);
  // Mapped to the other bot: that bot's answer for an invocation it does not own.
  assert.deepEqual(codes(await read(statePath(row), accessAssertion('client-other.access'))), [404, 'INVOCATION_NOT_FOUND']);
  for (const bad of [accessAssertion('client-bot.access', { exp: 1 }), accessAssertion('client-bot.access', { aud: ['d'.repeat(64)] }), accessAssertion('unlisted.access'), null]) {
    assert.deepEqual(codes(await read(statePath(row), bad)), [401, 'UNAUTHENTICATED']);
  }
  assert.deepEqual(seen, ['bot', 'other']);
  const reads = w.audits.filter((event) => event.eventType === 'room.floor_warden_read');
  assert.deepEqual(reads.map((e) => [e.subjectId, e.payload.view, e.outcome, e.reason]), [['bot', 'thread', 'accepted', null], ['other', 'state', 'refused', 'INVOCATION_NOT_FOUND']]);
  assert.equal(JSON.stringify([reads, w.logs]).includes('secret plan'), false);
});

test('with an Access assertion alone, a disabled bot, a revoked endpoint and leaving the room still end access', async (t) => {
  const w = await world(t, { access: accessMatcher() });
  const row = await w.invoke(BOT);
  const read = async (path) => {
    const res = await fetch(`${w.ingressUrl}${path}`, { headers: { 'cf-access-jwt-assertion': accessAssertion('client-bot.access') } });
    return codes({ status: res.status, body: await res.json() });
  };
  assert.equal((await read(statePath(row)))[0], 200);
  const original = w.registry.get(BOT);
  w.registry.set(BOT, { ...original, status: 'revoked' });
  assert.deepEqual(await read(threadPath(row)), [403, 'ENDPOINT_REVOKED']);
  w.registry.set(BOT, original);
  const member = w.repository.lookupRoomMember;
  w.repository.lookupRoomMember = async () => null;
  assert.deepEqual(await read(statePath(row)), [404, 'ROOM_NOT_FOUND']);
  w.repository.lookupRoomMember = member;
  // sigil bot disable sets this status; the Access path has no token to revoke.
  w.repository.lookupFloorWardenBot = async () => ({ bot_id: 'bot', endpoint_id: BOT, status: 'disabled' });
  assert.deepEqual(await read(statePath(row)), [403, 'BOT_NOT_ON_ROSTER']);
});
