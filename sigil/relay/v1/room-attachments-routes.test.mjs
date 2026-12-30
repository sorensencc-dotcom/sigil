// Room attachments (#276): upload, retrieval, and the send-time claim.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { createRelayServer } from './http-server.mjs';
import { createRoomHumanSigner } from './room-human-signer.mjs';
import { createMemoryRepository } from '../../cli/memory-repository.mjs';
import { createIdentity } from '../../cli/identity.mjs';
import { entryFromRegistryRow } from './trusted-endpoint.mjs';
import { ROOM_ATTACHMENT_BYTES_MAX } from '../../contracts/v1/room-message-schema.mjs';
import { ATTACHMENT_LIMITS, attachmentLimitsFromEnv } from './room-attachments.mjs';
import { matchPublicRoute } from './oauth/public-listener.mjs';

const SAMPLES = {
  png: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest-of-png')]),
  jpeg: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jfif')]),
  gif89: Buffer.from('GIF89a....'),
  pdf: Buffer.from('%PDF-1.7\n%...'),
};

// Declares a body over the cap, sends a few bytes, and waits for the answer
// without finishing the body: the relay must reject on the header alone.
function oversizedUpload(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method: 'POST', path, headers: { authorization: 'Bearer web', 'content-type': 'application/octet-stream', 'content-length': ROOM_ATTACHMENT_BYTES_MAX + 1 } }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => { req.destroy(); resolve({ status: res.statusCode, body: JSON.parse(text) }); });
    });
    req.on('error', (error) => { if (error.code !== 'ECONNRESET') reject(error); });
    req.write(SAMPLES.pdf);
  });
}

const withKeys = (row) => ({ ...row, keys: entryFromRegistryRow(row).keys });
const NOW = new Date('2026-10-02T12:01:00.000Z');
const principals = {
  'Bearer web': { endpoint_id: 'ep_web', owner_id: 'usr_chris', human_id: 'usr_chris' },
  'Bearer web2': { endpoint_id: 'ep_web2', owner_id: 'usr_chris', human_id: 'usr_chris' },
  'Bearer claude': { endpoint_id: 'ep_claude', owner_id: 'usr_chris' },
  'Bearer mate': { endpoint_id: 'ep_mate', owner_id: 'usr_mate', human_id: 'usr_mate' },
  'Bearer stranger': { endpoint_id: 'ep_stranger', owner_id: 'usr_other', human_id: 'usr_other' },
};

function raw(port, method, path, authorization, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const req = http.request({ hostname: '127.0.0.1', port, method, path, headers: { 'content-length': payload.length, ...headers, ...(authorization ? { authorization } : {}) } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        if ((res.headers['content-type'] ?? '').startsWith('application/json')) { try { json = JSON.parse(buf.toString('utf8')); } catch { json = null; } }
        resolve({ status: res.statusCode, headers: res.headers, body: json, bytes: buf });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function withWorld(fn, { attachmentLimits } = {}) {
  let clock = NOW;
  const human = createIdentity({ ownerId: 'usr_chris', endpointId: 'ep_web', kind: 'human' });
  const web2 = createIdentity({ ownerId: 'usr_chris', endpointId: 'ep_web2', kind: 'human' });
  const registry = new Map([
    ['ep_web', withKeys({ owner_id: 'usr_chris', status: 'active', kind: 'human', key_id: human.key_id, public_key: crypto.createPublicKey(human.public_key_pem) })],
    ['ep_web2', withKeys({ owner_id: 'usr_chris', status: 'active', kind: 'human', key_id: web2.key_id, public_key: crypto.createPublicKey(web2.public_key_pem) })],
    ['ep_claude', { owner_id: 'usr_chris', status: 'active', kind: 'agent' }],
    ['ep_mate', { owner_id: 'usr_mate', status: 'active', kind: 'human' }],
    ['ep_stranger', { owner_id: 'usr_other', status: 'active', kind: 'human' }],
  ]);
  const repository = createMemoryRepository({ registry });
  for (const id of ['room_1', 'room_2']) {
    await repository.createRoom({ conversationId: id, workspaceId: 'ws_usr_chris', name: id, createdByHumanId: 'usr_chris', ownerEndpointId: 'ep_web', now: NOW });
    await repository.addRoomMember({ conversationId: id, endpointId: 'ep_web2', role: 'member', responseMode: null, addedByHumanId: 'usr_chris', now: NOW });
    await repository.addRoomMember({ conversationId: id, endpointId: 'ep_mate', role: 'member', responseMode: null, addedByHumanId: 'usr_chris', now: NOW });
    await repository.addRoomMember({ conversationId: id, endpointId: 'ep_claude', role: 'member', responseMode: 'mentions_only', addedByHumanId: 'usr_chris', now: NOW });
  }
  const systemIdentity = createIdentity({ ownerId: 'relay_system', endpointId: 'ep_relay_system', kind: 'system' });
  await repository.ensureRoomSystemEndpoint({ identity: systemIdentity, now: NOW });
  const stream = { notify() {}, notifyReceipt() {}, notifyRoom: () => true };
  const base = createRoomHumanSigner({ identity: human, repository });
  const humanSigner = { ...base, signForEndpoint: async (id) => (id === 'ep_web2' ? { privateKey: crypto.createPrivateKey(web2.private_key_pem), endpoint: { owner_id: 'usr_chris', endpoint_id: 'ep_web2', kind: 'human', key_id: web2.key_id } } : base.signForEndpoint(id)) };
  const server = createRelayServer({ registry, repository, stream, now: () => clock, attachmentLimits, roomSystemIdentity: systemIdentity, humanSigner, authenticate: async (request) => principals[request.headers.authorization] ?? null });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { await fn({ port: server.address().port, repository, advance: (ms) => { clock = new Date(clock.getTime() + ms); } }); } finally { await new Promise((resolve) => server.close(resolve)); }
}

const upload = (w, room, body, auth = 'Bearer web', headers = { 'content-type': 'application/octet-stream' }) => raw(w.port, 'POST', `/v1/rooms/${room}/attachments`, auth, { body, headers });
const fetchAttachment = (w, room, id, auth = 'Bearer web') => raw(w.port, 'GET', `/v1/rooms/${room}/attachments/${id}`, auth);
const send = (w, room, body, auth = 'Bearer web') => raw(w.port, 'POST', `/v1/rooms/${room}/messages`, auth, { body: { idempotency_key: `k_${crypto.randomUUID()}`, ...body }, headers: { 'content-type': 'application/json' } });
const discard = (w, room, id, auth = 'Bearer web') => raw(w.port, 'DELETE', `/v1/rooms/${room}/attachments/${id}`, auth);
const ref = (res) => ({ attachment_id: res.body.attachment_id, media_type: res.body.media_type, bytes: res.body.bytes, sha256: res.body.sha256 });

test('a human member uploads a file and gets the sniffed reference back', async () => {
  await withWorld(async (w) => {
    const res = await upload(w, 'room_1', SAMPLES.png, 'Bearer web', { 'content-type': 'application/pdf' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.match(res.body.attachment_id, /^att_[0-9a-f]{32}$/);
    assert.equal(res.body.media_type, 'image/png');
    assert.equal(res.body.bytes, SAMPLES.png.length);
    assert.equal(res.body.sha256, crypto.createHash('sha256').update(SAMPLES.png).digest('hex'));
  });
});

test('upload refuses an unsupported type, an empty body, an oversized body, a non-member, and an agent', async () => {
  await withWorld(async (w) => {
    const svg = await upload(w, 'room_1', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'Bearer web', { 'content-type': 'image/png' });
    assert.equal(svg.status, 415);
    assert.equal(svg.body.code, 'ATTACHMENT_TYPE_UNSUPPORTED');
    assert.equal((await upload(w, 'room_1', Buffer.alloc(0))).body.code, 'ATTACHMENT_EMPTY');
    const big = await oversizedUpload(w.port, '/v1/rooms/room_1/attachments');
    assert.equal(big.status, 413);
    assert.equal(big.body.code, 'ATTACHMENT_TOO_LARGE');
    const stranger = await upload(w, 'room_1', SAMPLES.png, 'Bearer stranger');
    assert.equal(stranger.status, 404);
    assert.equal(stranger.body.code, 'ROOM_NOT_FOUND');
    const agent = await upload(w, 'room_1', SAMPLES.png, 'Bearer claude');
    assert.equal(agent.status, 403);
    assert.equal(agent.body.code, 'HUMAN_CONTEXT_REQUIRED');
    assert.equal((await upload(w, 'room_1', SAMPLES.png, null)).status, 401);
  });
});

test('upload refuses a file that would take the room past 100 MB', async () => {
  await withWorld(async (w) => {
    const filler = { attachmentId: `att_${'0'.repeat(32)}`, roomId: 'room_1', uploaderEndpointId: 'ep_mate', uploaderHumanId: 'usr_mate', mediaType: 'application/pdf', sha256: 'a'.repeat(64), now: NOW };
    const bytes = ATTACHMENT_LIMITS.roomBytes - 4;
    await w.repository.createRoomAttachment({ ...filler, bytes, content: Buffer.alloc(0) });
    const full = await upload(w, 'room_1', SAMPLES.png);
    assert.equal(full.status, 413);
    assert.equal(full.body.code, 'ROOM_ATTACHMENTS_FULL');
    assert.equal((await upload(w, 'room_2', SAMPLES.png)).status, 201, 'the cap is per room');
  });
});

test('a pending upload is not served, even to its uploader', async () => {
  await withWorld(async (w) => {
    const up = await upload(w, 'room_1', SAMPLES.png);
    const res = await fetchAttachment(w, 'room_1', up.body.attachment_id);
    assert.equal(res.status, 404);
    assert.equal(res.body.code, 'ATTACHMENT_NOT_FOUND');
  });
});

test('a message claims its uploads, and members and agents fetch the bytes with safe headers', async () => {
  await withWorld(async (w) => {
    const a = await upload(w, 'room_1', SAMPLES.png);
    const b = await upload(w, 'room_1', SAMPLES.pdf);
    const sent = await send(w, 'room_1', { text: '', attachments: [ref(a), ref(b)] });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    const row = await w.repository.lookupRoomMessage('room_1', sent.body.message_id);
    assert.deepEqual(row.envelope.body.attachments, [ref(a), ref(b)]);
    for (const auth of ['Bearer web', 'Bearer web2', 'Bearer claude']) {
      const res = await fetchAttachment(w, 'room_1', a.body.attachment_id, auth);
      assert.equal(res.status, 200, auth);
      assert.deepEqual(res.bytes, SAMPLES.png);
      assert.equal(res.headers['content-type'], 'image/png');
      assert.equal(res.headers['content-length'], String(SAMPLES.png.length));
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.headers['content-disposition'], 'attachment');
    }
    assert.equal((await fetchAttachment(w, 'room_1', b.body.attachment_id)).headers['content-type'], 'application/pdf');
  });
});

test('retrieval answers 404 to a non-member, a removed member, another room, and a malformed id', async () => {
  await withWorld(async (w) => {
    const a = await upload(w, 'room_1', SAMPLES.png);
    assert.equal((await send(w, 'room_1', { text: 'x', attachments: [ref(a)] })).status, 201);
    assert.equal((await fetchAttachment(w, 'room_1', a.body.attachment_id, 'Bearer stranger')).status, 404);
    assert.equal((await fetchAttachment(w, 'room_2', a.body.attachment_id)).status, 404);
    assert.equal((await fetchAttachment(w, 'room_1', 'att_nope')).status, 404);
    assert.equal((await fetchAttachment(w, 'room_1', a.body.attachment_id, 'Bearer web2')).status, 200);
    await w.repository.removeRoomMember({ conversationId: 'room_1', endpointId: 'ep_web2', now: NOW });
    assert.equal((await fetchAttachment(w, 'room_1', a.body.attachment_id, 'Bearer web2')).status, 404);
  });
});

test('send rejects another member\'s upload, a cross-room id, a digest or type mismatch, an unknown id, and a second claim', async () => {
  await withWorld(async (w) => {
    const mine = await upload(w, 'room_1', SAMPLES.png);
    const theirs = await upload(w, 'room_1', SAMPLES.jpeg, 'Bearer web2');
    const elsewhere = await upload(w, 'room_2', SAMPLES.gif89);
    const cases = [
      ['another member\'s upload', [ref(theirs)]],
      ['a cross-room id', [ref(elsewhere)]],
      ['a digest mismatch', [{ ...ref(mine), sha256: 'b'.repeat(64) }]],
      ['a type mismatch', [{ ...ref(mine), media_type: 'image/gif' }]],
      ['a size mismatch', [{ ...ref(mine), bytes: ref(mine).bytes + 1 }]],
      ['an unknown id', [{ ...ref(mine), attachment_id: `att_${'f'.repeat(32)}` }]],
      ['one good and one bad', [ref(mine), ref(theirs)]],
    ];
    for (const [name, attachments] of cases) {
      const res = await send(w, 'room_1', { text: 'x', attachments });
      assert.equal(res.status, 400, name);
      assert.equal(res.body.code, 'ATTACHMENT_NOT_FOUND', name);
    }
    assert.equal((await fetchAttachment(w, 'room_1', mine.body.attachment_id)).status, 404, 'a failed send leaves the upload pending');
    assert.equal((await send(w, 'room_1', { text: 'x', attachments: [ref(mine)] })).status, 201);
    const again = await send(w, 'room_1', { text: 'again', attachments: [ref(mine)] });
    assert.equal(again.status, 400);
    assert.equal(again.body.code, 'ATTACHMENT_NOT_FOUND');
  });
});

test('a retried send with the same idempotency key replays without claiming twice', async () => {
  await withWorld(async (w) => {
    const a = await upload(w, 'room_1', SAMPLES.png);
    const body = { idempotency_key: 'k_same', text: 'x', attachments: [ref(a)] };
    const first = await send(w, 'room_1', body);
    const second = await send(w, 'room_1', body);
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.body.message_id, first.body.message_id);
  });
});

test('two concurrent sends with one key and one attachment store one message and both answer with it', async () => {
  await withWorld(async (w) => {
    const a = await upload(w, 'room_1', SAMPLES.png);
    const body = { idempotency_key: 'k_race', text: 'x', attachments: [ref(a)] };
    // Force the race: the first claim waits until both requests have passed
    // their idempotency lookups (route replay check and accept check, 2 each).
    const { lookupIdempotency, claimRoomAttachments } = w.repository;
    let lookups = 0;
    let held = false;
    w.repository.lookupIdempotency = async (...args) => { lookups += 1; return lookupIdempotency(...args); };
    w.repository.claimRoomAttachments = async (...args) => {
      if (!held) {
        held = true;
        for (let i = 0; i < 200 && lookups < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
        assert.ok(lookups >= 4, `both requests reached the accept check (lookups ${lookups})`);
      }
      return claimRoomAttachments(...args);
    };
    const [first, second] = await Promise.all([send(w, 'room_1', body), send(w, 'room_1', body)]);
    assert.deepEqual([first.status, second.status].sort(), [200, 201], JSON.stringify([first.body, second.body]));
    assert.equal(first.body.message_id, second.body.message_id);
    assert.equal((await w.repository.listRoomMessages('room_1')).filter((r) => r.envelope.message_type === 'room.message').length, 1);
  });
});

test('the reaper removes an unclaimed upload after an hour and keeps attached ones', async () => {
  await withWorld(async (w) => {
    const claimed = await upload(w, 'room_1', SAMPLES.png);
    const orphan = await upload(w, 'room_1', SAMPLES.pdf);
    assert.equal((await send(w, 'room_1', { text: 'x', attachments: [ref(claimed)] })).status, 201);
    assert.equal(await w.repository.deleteStalePendingRoomAttachments({ olderThan: new Date(NOW.getTime() + 1) }), 1);
    assert.equal((await fetchAttachment(w, 'room_1', claimed.body.attachment_id)).status, 200);
    assert.equal(await w.repository.claimRoomAttachments({ roomId: 'room_1', senderEndpointId: 'ep_web', messageId: 'm', attachments: [ref(orphan)], now: NOW }), 0);
  });
});

// Every PNG sample is the same size, so limits are counted in files.
const FILE = SAMPLES.png.length;
const limits = (over) => ({ attachmentLimits: { ...ATTACHMENT_LIMITS, ...over } });
const HOUR = 60 * 60_000;

test('one human is capped across endpoints and another member can still upload', async () => {
  await withWorld(async (w) => {
    const first = await upload(w, 'room_1', SAMPLES.png);
    assert.equal((await send(w, 'room_1', { text: 'x', attachments: [ref(first)] })).status, 201);
    assert.equal((await upload(w, 'room_1', SAMPLES.png, 'Bearer web2')).status, 201);
    for (const auth of ['Bearer web', 'Bearer web2']) {
      const over = await upload(w, 'room_1', SAMPLES.png, auth);
      assert.equal(over.status, 413, auth);
      assert.equal(over.body.code, 'USER_ATTACHMENTS_FULL', auth);
    }
    assert.equal((await upload(w, 'room_1', SAMPLES.png, 'Bearer mate')).status, 201);
    assert.equal((await upload(w, 'room_2', SAMPLES.png)).status, 201, 'the cap is per room');
  }, limits({ userBytes: 2 * FILE }));
});

test('unsent uploads are capped, and sending one frees the allowance', async () => {
  await withWorld(async (w) => {
    const first = await upload(w, 'room_1', SAMPLES.png);
    const over = await upload(w, 'room_1', SAMPLES.png);
    assert.equal(over.status, 413);
    assert.equal(over.body.code, 'ATTACHMENT_PENDING_LIMIT');
    assert.equal((await send(w, 'room_1', { text: 'x', attachments: [ref(first)] })).status, 201);
    assert.equal((await upload(w, 'room_1', SAMPLES.png)).status, 201);
  }, limits({ userPendingBytes: FILE }));
});

test('an abandoned upload stops counting once it expires, without waiting for the reaper', async () => {
  await withWorld(async (w) => {
    const abandoned = await upload(w, 'room_1', SAMPLES.png);
    w.advance(HOUR);
    assert.equal((await upload(w, 'room_1', SAMPLES.png, 'Bearer mate')).body.code, 'ROOM_ATTACHMENTS_FULL', 'still live at exactly the limit');
    w.advance(1);
    assert.equal((await upload(w, 'room_1', SAMPLES.png, 'Bearer mate')).status, 201);
    const late = await send(w, 'room_1', { text: 'x', attachments: [ref(abandoned)] });
    assert.equal(late.status, 400, 'what was not counted cannot be sent');
  }, limits({ roomBytes: FILE }));
});

test('retrying a send after the upload expired says to attach the file again', async () => {
  await withWorld(async (w) => {
    const up = await upload(w, 'room_1', SAMPLES.png);
    w.advance(HOUR + 1);
    await upload(w, 'room_1', SAMPLES.pdf, 'Bearer mate');
    const res = await send(w, 'room_1', { text: 'x', attachments: [ref(up)] });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'ATTACHMENT_NOT_FOUND');
    assert.match(res.body.message, /Unsent uploads expire.*Attach the file again/);
  });
});

test('the uploader can discard an unsent upload, which frees its quota', async () => {
  await withWorld(async (w) => {
    const up = await upload(w, 'room_1', SAMPLES.png);
    const id = up.body.attachment_id;
    for (const auth of ['Bearer web2', 'Bearer mate', 'Bearer stranger']) assert.equal((await discard(w, 'room_1', id, auth)).status, 404, auth);
    assert.equal((await discard(w, 'room_1', id, 'Bearer claude')).status, 403);
    assert.equal((await discard(w, 'room_2', id)).status, 404);
    assert.equal((await upload(w, 'room_1', SAMPLES.png)).body.code, 'ROOM_ATTACHMENTS_FULL');
    assert.equal((await discard(w, 'room_1', id)).status, 200);
    assert.equal((await discard(w, 'room_1', id)).status, 404);
    const next = await upload(w, 'room_1', SAMPLES.png);
    assert.equal(next.status, 201);
    assert.equal((await send(w, 'room_1', { text: 'x', attachments: [ref(next)] })).status, 201);
    assert.equal((await discard(w, 'room_1', next.body.attachment_id)).status, 404, 'a sent file stays');
    assert.equal((await fetchAttachment(w, 'room_1', next.body.attachment_id)).status, 200);
  }, limits({ roomBytes: FILE }));
});

test('the browser listener lets DELETE through for an attachment only', () => {
  assert.equal(matchPublicRoute('DELETE', '/v1/rooms/room_1/attachments/att_1'), 'rooms');
  assert.equal(matchPublicRoute('DELETE', '/v1/rooms/room_1/attachments'), null);
  assert.equal(matchPublicRoute('DELETE', '/v1/rooms/room_1/messages/msg_1'), null);
});

test('limits come from the environment, and a bad value keeps the default', () => {
  const read = attachmentLimitsFromEnv({ SIGIL_ATTACHMENT_ROOM_MAX_BYTES: '10', SIGIL_ATTACHMENT_USER_MAX_BYTES: '-1', SIGIL_ATTACHMENT_PENDING_TTL_MS: '5' });
  assert.deepEqual(read, { ...ATTACHMENT_LIMITS, roomBytes: 10, pendingTtlMs: 5 });
});
