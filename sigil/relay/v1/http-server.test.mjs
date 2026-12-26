import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { signedBytes } from './validate-envelope.mjs';
import { createRelayServer } from './http-server.mjs';
import { hashBearerToken } from './transport-auth.mjs';
import { parseAttestationObject } from './approval-ceremony.mjs';
import { entryFromRegistryRow } from './trusted-endpoint.mjs';
const withKeys = (row) => ({ ...row, keys: entryFromRegistryRow(row).keys });

function cborInt(value) { return value >= 0 ? Buffer.from([value]) : Buffer.from([0x20 + (-1 - value)]); }
function cborMap(entries) { return Buffer.concat([Buffer.from([0xa0 + entries.length]), ...entries.flatMap(([key, value]) => [typeof key === 'string' ? Buffer.concat([Buffer.from([0x60 + key.length]), Buffer.from(key)]) : cborInt(key), value])]); }
function cborBytes(value) { return Buffer.concat([Buffer.from([0x58, value.length]), value]); }

test('relay clock function is evaluated for each request', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const envelope = JSON.parse(fs.readFileSync(new URL('../../contracts/v1/envelope.example.json', import.meta.url)));
  envelope.created_at = '2026-08-19T15:00:00.000Z'; envelope.expires_at = '2026-08-19T16:00:00.000Z';
  envelope.sender.endpoint_id = 'ep_codex'; envelope.sender.owner_id = 'usr_codex_owner'; envelope.sender.key_id = 'key_01JEXAMPLE'; envelope.recipient = { endpoint_id: 'ep_codex', owner_id: 'usr_codex_owner' };
  envelope.signature.value = crypto.sign(null, signedBytes(envelope), privateKey).toString('base64url');
  const repository = {
    async withTransaction(fn) { return fn(null); }, async lookupIdempotency() { return null; },
    async lookupAcceptedMessageId() { return null; }, async lookupTaskRequest() { return null; }, async lookupCapabilityRegistration(capability) { return { capability, namespace: capability.split('/')[0], risk_tier: 'standard' }; },
    async lookupActiveCapabilityGrants() { return []; }, async reserveRateLimit() { return { count: 1, allowed: true }; },
    async countOpenDeliveries() { return 0; }, async persistAcceptedEnvelope(row) { return { message_id: row.envelope.message_id }; },
  };
  let calls = 0;
  const server = createRelayServer({
    registry: new Map([['ep_codex', withKeys({ owner_id: 'usr_codex_owner', status: 'active', key_id: 'key_01JEXAMPLE', public_key: publicKey })]]),
    repository, now: () => (++calls === 1 ? new Date('2026-08-18T15:00:00.000Z') : new Date('2026-08-19T15:00:01.000Z')),
  });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const first = await request(port, { method: 'POST', path: '/v1/envelopes', body: envelope });
  const second = await request(port, { method: 'POST', path: '/v1/envelopes', body: envelope });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(first.status, 400);
  assert.equal(first.body.code, 'INVALID_ENVELOPE');
  assert.match(first.body.message, /clock-skew tolerance/);
  assert.equal(second.status, 202);
  assert.equal(calls, 2);
});
test('GET /v1/health returns 200 with status ok and requires no authentication', async () => {
  const server = createRelayServer({ registry: new Map(), tokenHashes: new Map([['nonexistent', 'ep_someone']]) });
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const result = await request(port, { method: 'GET', path: '/v1/health' });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { status: 'ok' });
});

test('GET /v1/health reports registry_refresh when registryRefreshAvailable is provided', async () => {
  const server = createRelayServer({ registry: new Map(), tokenHashes: new Map([['nonexistent', 'ep_someone']]), registryRefreshAvailable: () => true });
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const result = await request(port, { method: 'GET', path: '/v1/health' });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { status: 'ok', registry_refresh: true });
});

test('GET /v1/health shows stream drop counts to a loopback Host only, even while the database is down', async () => {
  const stats = { since: '2026-12-23T00:00:00.000Z', agent: 3, browser: 1 };
  const server = createRelayServer({ registry: new Map(), stream: { disconnectStats: () => stats }, repository: { query: async () => { throw new Error('down'); } }, logger: { error() {} } });
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const health = (host) => new Promise((resolve, reject) => {
    http.get({ port, path: '/v1/health', headers: { host } }, (response) => {
      let body = ''; response.on('data', (chunk) => { body += chunk; }); response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(body) }));
    }).on('error', reject);
  });
  const local = [await health(`127.0.0.1:${port}`), await health(`localhost:${port}`), await health(`[::1]:${port}`)];
  const proxied = [await health('relay.example.test'), await health('127.0.0.1.example.test')];
  await new Promise((resolve) => server.close(resolve));
  for (const result of local) assert.deepEqual(result, { status: 503, body: { status: 'degraded', streams: stats, db: 'unavailable' } });
  for (const result of proxied) assert.deepEqual(result, { status: 503, body: { status: 'degraded', db: 'unavailable' } });
});

test('GET /v1/health shows the public listener counts to a loopback Host only', async () => {
  const counters = { 'sigil_public_rate_limited_total{limit=visitor}': 2, 'sigil_sign_in_total{method=passkey,outcome=ok}': 1, 'sigil_other_total{}': 9 };
  const server = createRelayServer({ registry: new Map(), resendMetrics: { counters: () => counters } });
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const health = (host) => new Promise((resolve, reject) => {
    http.get({ port, path: '/v1/health', headers: { host } }, (response) => {
      let body = ''; response.on('data', (chunk) => { body += chunk; }); response.on('end', () => resolve(JSON.parse(body)));
    }).on('error', reject);
  });
  const local = await health(`127.0.0.1:${port}`);
  const proxied = await health('relay.example.test');
  await new Promise((resolve) => server.close(resolve));
  const { 'sigil_other_total{}': _, ...shown } = counters;
  assert.deepEqual(local.public_listener, shown);
  assert.equal(proxied.public_listener, undefined);
});

test('HTTP relay accepts signed envelope and returns request ID', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const envelope = JSON.parse(fs.readFileSync(new URL('../../contracts/v1/envelope.example.json', import.meta.url)));
  envelope.created_at = '2026-08-13T12:00:00.000Z'; envelope.expires_at = '2026-08-14T00:00:00.000Z';
  envelope.signature.value = crypto.sign(null, signedBytes(envelope), privateKey).toString('base64url');
  const server = createRelayServer({ registry: new Map([['ep_codex', withKeys({ owner_id: 'usr_codex_owner', status: 'active', key_id: 'key_01JEXAMPLE', public_key: publicKey })]]), persist: () => {}, now: new Date('2026-08-13T12:01:00Z') });
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const result = await new Promise((resolve, reject) => {
    const request = http.request({ port, method: 'POST', path: '/v1/envelopes', headers: { 'content-type': 'application/json', 'x-sigil-request-id': 'req_http_1' } }, (response) => { let body = ''; response.on('data', (chunk) => body += chunk); response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: JSON.parse(body) })); });
    request.on('error', reject); request.end(JSON.stringify(envelope));
  });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 202); assert.equal(result.body.request_id, 'req_http_1');
});

test('HTTP relay rejects an unknown recipient before persistence', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const envelope = JSON.parse(fs.readFileSync(new URL('../../contracts/v1/envelope.example.json', import.meta.url)));
  envelope.created_at = '2026-08-13T12:00:00.000Z'; envelope.expires_at = '2026-08-14T00:00:00.000Z';
  envelope.recipient = { endpoint_id: 'ep_typo', owner_id: 'usr_unknown' };
  envelope.signature.value = crypto.sign(null, signedBytes(envelope), privateKey).toString('base64url');
  let persisted = false;
  const repository = {
    async withTransaction(fn) { return fn(null); }, async lookupIdempotency() { return null; }, async lookupAcceptedMessageId() { return null; }, async lookupTaskRequest() { return null; },
    async lookupRecipientEndpoint() { return null; }, async lookupCapabilityRegistration(capability) { return { capability, namespace: capability.split('/')[0], risk_tier: 'standard' }; },
    async lookupActiveCapabilityGrants() { return []; }, async reserveRateLimit() { return { count: 1, allowed: true }; }, async countOpenDeliveries() { return 0; },
    async persistAcceptedEnvelope() { persisted = true; return { message_id: envelope.message_id }; }
  };
  const server = createRelayServer({ registry: new Map([['ep_codex', withKeys({ owner_id: 'usr_codex_owner', status: 'active', key_id: 'key_01JEXAMPLE', public_key: publicKey })]]), repository, now: new Date('2026-08-13T12:01:00Z') });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const result = await request(port, { method: 'POST', path: '/v1/envelopes', body: envelope });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 400); assert.equal(result.body.code, 'RECIPIENT_NOT_FOUND'); assert.equal(result.body.details.recipient_id, 'ep_typo'); assert.equal(persisted, false);
});

test('HTTP relay defaults to repository persistence with canonical acceptance data', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const envelope = JSON.parse(fs.readFileSync(new URL('../../contracts/v1/envelope.example.json', import.meta.url)));
  envelope.created_at = '2026-08-13T12:00:00.000Z'; envelope.expires_at = '2026-08-14T00:00:00.000Z';
  envelope.signature.value = crypto.sign(null, signedBytes(envelope), privateKey).toString('base64url');
  const persisted = [];
  const repository = {
    async withTransaction(fn) { return fn(null); },
    async lookupIdempotency() { return null; },
    async lookupAcceptedMessageId() { return null; }, async lookupTaskRequest() { return null; },
    async lookupCapabilityRegistration(capability) { return { capability, namespace: capability.split('/')[0], risk_tier: 'standard' }; },
    async lookupActiveCapabilityGrants() { return []; },
    async reserveRateLimit() { return { count: 1, allowed: true }; },
    async countOpenDeliveries() { return 0; },
    async persistAcceptedEnvelope(row) { persisted.push(row); return { message_id: row.envelope.message_id }; }
  };
  const server = createRelayServer({
    registry: new Map([['ep_codex', withKeys({ owner_id: 'usr_codex_owner', status: 'active', key_id: 'key_01JEXAMPLE', public_key: publicKey })]]),
    repository, now: new Date('2026-08-13T12:01:00Z')
  });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const result = await request(port, { method: 'POST', path: '/v1/envelopes', body: envelope });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 202);
  assert.equal(persisted.length, 1);
  assert.deepEqual(persisted[0].canonical_bytes, signedBytes(envelope));
  assert.equal(persisted[0].action_hash, persisted[0].canonical_hash);
});

test('HTTP relay propagates stream_seq.enabled into local acceptance', async () => {
  for (const [enabled, expected] of [[false, null], [true, 17n]]) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const envelope = JSON.parse(fs.readFileSync(new URL('../../contracts/v1/envelope.example.json', import.meta.url)));
    envelope.message_id = `msg_http_stream_${enabled}`;
    envelope.idempotency_key = `send_http_stream_${enabled}`;
    envelope.message_type = 'chat.message';
    envelope.body = { text: 'stream config propagation' };
    envelope.created_at = '2026-08-13T12:00:00.000Z'; envelope.expires_at = '2026-08-14T00:00:00.000Z';
    envelope.signature.value = crypto.sign(null, signedBytes(envelope), privateKey).toString('base64url');
    const persisted = [];
    const assignments = [];
    const repository = {
      async withTransaction(fn) { return fn({ id: 'http-stream-client' }); },
      async lookupIdempotency() { return null; }, async lookupAcceptedMessageId() { return null; }, async lookupTaskRequest() { return null; },
      async lookupCapabilityRegistration(capability) { return { capability }; }, async lookupActiveCapabilityGrants() { return []; },
      async reserveRateLimit() { return { count: 1, allowed: true }; }, async countOpenDeliveries() { return 0; },
      async assignStreamSequence(client, senderEndpointId, conversationId) { assignments.push({ client, senderEndpointId, conversationId }); return 17n; },
      async persistAcceptedEnvelope(row) { persisted.push(row); return { message_id: row.envelope.message_id, duplicate: false }; },
    };
    const server = createRelayServer({
      registry: new Map([['ep_codex', withKeys({ owner_id: 'usr_codex_owner', status: 'active', key_id: 'key_01JEXAMPLE', public_key: publicKey })]]),
      repository, stream_seq: { enabled }, now: new Date('2026-08-13T12:01:00Z'),
    });
    await new Promise((resolve) => server.listen(0, resolve));
    const result = await request(server.address().port, { method: 'POST', path: '/v1/envelopes', body: envelope });
    await new Promise((resolve) => server.close(resolve));
    assert.equal(result.status, 202);
    assert.equal(persisted[0].streamSeq, expected);
    assert.equal(assignments.length, enabled ? 1 : 0);
  }
});

test('a relay with --domain configured rejects a foreign-domain recipient with RECIPIENT_NOT_LOCAL via the repository-backed accept path, before the directory-link gate', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const envelope = JSON.parse(fs.readFileSync(new URL('../../contracts/v1/envelope.example.json', import.meta.url)));
  envelope.created_at = '2026-08-25T12:00:00.000Z'; envelope.expires_at = '2026-08-25T13:00:00.000Z';
  envelope.recipient = { endpoint_id: 'ep_claude@other.example.com', owner_id: 'usr_claude_owner' };
  envelope.signature.value = crypto.sign(null, signedBytes(envelope), privateKey).toString('base64url');
  const repository = {
    async withTransaction(fn) { return fn(null); },
    async lookupIdempotency() { return null; },
    async lookupAcceptedMessageId() { return null; }, async lookupTaskRequest() { return null; },
    async lookupCapabilityRegistration(capability) { return { capability, namespace: capability.split('/')[0], risk_tier: 'standard' }; },
    async lookupActiveCapabilityGrants() { return []; },
    async reserveRateLimit() { return { count: 1, allowed: true }; },
    async countOpenDeliveries() { return 0; },
    // No directory link exists for this foreign recipient -- if the
    // recipient-locality check did not run before this gate, the request
    // would be rejected with DIRECTORY_LINK_REQUIRED instead of the correct
    // RECIPIENT_NOT_LOCAL diagnostic.
    async lookupActiveDirectoryLink() { return null; },
    async persistAcceptedEnvelope(row) { return { message_id: row.envelope.message_id }; }
  };
  const server = createRelayServer({
    registry: new Map([['ep_codex', withKeys({ owner_id: 'usr_codex_owner', status: 'active', key_id: 'key_01JEXAMPLE', public_key: publicKey })]]),
    repository, now: new Date('2026-08-25T12:01:00Z'), relayDomain: 'relay.example.com',
  });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const result = await request(port, { method: 'POST', path: '/v1/envelopes', body: envelope });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'RECIPIENT_NOT_LOCAL');
  assert.equal(result.body.details.recipientDomain, 'other.example.com');
  assert.equal(result.body.details.relayDomain, 'relay.example.com');
});

test('HTTP relay does not notify when durable persistence fails', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const envelope = JSON.parse(fs.readFileSync(new URL('../../contracts/v1/envelope.example.json', import.meta.url)));
  envelope.created_at = '2026-08-13T12:00:00.000Z'; envelope.expires_at = '2026-08-14T00:00:00.000Z';
  envelope.signature.value = crypto.sign(null, signedBytes(envelope), privateKey).toString('base64url');
  const notifications = [];
  const server = createRelayServer({
    registry: new Map([['ep_codex', withKeys({ owner_id: 'usr_codex_owner', status: 'active', key_id: 'key_01JEXAMPLE', public_key: publicKey })]]),
    repository: { async withTransaction(fn) { return fn(null); }, async lookupIdempotency() { return null; }, async lookupAcceptedMessageId() { return null; }, async lookupTaskRequest() { return null; }, async lookupCapabilityRegistration(capability) { return { capability, namespace: capability.split('/')[0], risk_tier: 'standard' }; }, async lookupActiveCapabilityGrants() { return []; }, async reserveRateLimit() { return { count: 1, allowed: true }; }, async countOpenDeliveries() { return 0; }, async persistAcceptedEnvelope() { throw new Error('database unavailable'); } },
    stream: { notify(...args) { notifications.push(args); } }, now: new Date('2026-08-13T12:01:00Z')
  });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const result = await request(port, { method: 'POST', path: '/v1/envelopes', body: envelope });
  await new Promise((resolve) => server.close(resolve));
  // toResponse (accept-envelope.mjs) treats an unexpected persist throw as
  // an internal error, not a validation rejection: 500/INTERNAL_ERROR with a
  // generic message, never the raw exception text (which could carry
  // internal detail like DB connection info) -- see TODOS.md's
  // accept-envelope.mjs message-leak entry.
  assert.equal(result.status, 500);
  assert.equal(result.body.code, 'INTERNAL_ERROR');
  assert.equal(result.body.message, 'Internal error');
  assert.deepEqual(notifications, []);
});

test('HTTP relay returns prior acceptance for duplicate idempotency retry', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const envelope = JSON.parse(fs.readFileSync(new URL('../../contracts/v1/envelope.example.json', import.meta.url)));
  envelope.created_at = '2026-08-13T12:00:00.000Z'; envelope.expires_at = '2026-08-14T00:00:00.000Z';
  envelope.signature.value = crypto.sign(null, signedBytes(envelope), privateKey).toString('base64url');
  const persisted = []; const notifications = []; const canonicalHash = crypto.createHash('sha256').update(signedBytes(envelope)).digest('hex');
  const repository = {
    async withTransaction(fn) { return fn(null); },
    async lookupIdempotency() { return persisted.length ? { message_id: envelope.message_id, canonical_hash: canonicalHash } : null; },
    async lookupAcceptedMessageId() { return null; }, async lookupTaskRequest() { return null; },
    async lookupCapabilityRegistration(capability) { return { capability, namespace: capability.split('/')[0], risk_tier: 'standard' }; },
    async lookupActiveCapabilityGrants() { return []; },
    async reserveRateLimit() { return { count: 1, allowed: true }; },
    async countOpenDeliveries() { return 0; },
    async persistAcceptedEnvelope(row) { persisted.push(row); return { message_id: row.envelope.message_id }; }
  };
  const server = createRelayServer({
    registry: new Map([['ep_codex', withKeys({ owner_id: 'usr_codex_owner', status: 'active', key_id: 'key_01JEXAMPLE', public_key: publicKey })]]),
    repository, stream: { notify(...args) { notifications.push(args); } }, now: new Date('2026-08-13T12:01:00Z')
  });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const first = await request(port, { method: 'POST', path: '/v1/envelopes', body: envelope });
  const second = await request(port, { method: 'POST', path: '/v1/envelopes', body: envelope });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(first.status, 202); assert.equal(first.body.duplicate, false);
  assert.equal(second.status, 202); assert.equal(second.body.duplicate, true);
  assert.equal(second.body.message_id, first.body.message_id);
  assert.equal(persisted.length, 1); assert.equal(notifications.length, 1);
});

test('HTTP relay rejects conflicting idempotency retry', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const envelope = JSON.parse(fs.readFileSync(new URL('../../contracts/v1/envelope.example.json', import.meta.url)));
  envelope.created_at = '2026-08-13T12:00:00.000Z'; envelope.expires_at = '2026-08-14T00:00:00.000Z';
  envelope.signature.value = crypto.sign(null, signedBytes(envelope), privateKey).toString('base64url');
  const originalHash = crypto.createHash('sha256').update(signedBytes(envelope)).digest('hex');
  const repository = {
    async withTransaction(fn) { return fn(null); },
    async lookupIdempotency() { return { message_id: envelope.message_id, canonical_hash: originalHash }; },
    async lookupAcceptedMessageId() { return null; }, async lookupTaskRequest() { return null; },
    async lookupCapabilityRegistration(capability) { return { capability, namespace: capability.split('/')[0], risk_tier: 'standard' }; },
    async lookupActiveCapabilityGrants() { return []; },
    async reserveRateLimit() { return { count: 1, allowed: true }; },
    async countOpenDeliveries() { return 0; },
    async persistAcceptedEnvelope() { throw new Error('must not persist conflicting retry'); }
  };
  const server = createRelayServer({
    registry: new Map([['ep_codex', withKeys({ owner_id: 'usr_codex_owner', status: 'active', key_id: 'key_01JEXAMPLE', public_key: publicKey })]]),
    repository, now: new Date('2026-08-13T12:01:00Z')
  });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const retry = { ...envelope, body: { ...envelope.body, changed: true } };
  retry.signature = { ...retry.signature, value: crypto.sign(null, signedBytes(retry), privateKey).toString('base64url') };
  const result = await request(port, { method: 'POST', path: '/v1/envelopes', body: retry });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 409); assert.equal(result.body.code, 'DUPLICATE_MESSAGE');
});

test('HTTP relay notifies recipient stream after acceptance', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const envelope = JSON.parse(fs.readFileSync(new URL('../../contracts/v1/envelope.example.json', import.meta.url)));
  envelope.created_at = '2026-08-13T12:00:00.000Z'; envelope.expires_at = '2026-08-14T00:00:00.000Z'; envelope.recipient.endpoint_id = 'ep_claude'; envelope.signature.value = crypto.sign(null, signedBytes(envelope), privateKey).toString('base64url');
  const notifications = []; const stream = { notify: (endpointId, messageId) => { notifications.push({ endpointId, messageId }); return true; } };
  const repository = {
    async withTransaction(fn) { return fn(null); },
    async lookupIdempotency() { return null; },
    async lookupAcceptedMessageId() { return null; }, async lookupTaskRequest() { return null; },
    async lookupCapabilityRegistration(capability) { return { capability, namespace: capability.split('/')[0], risk_tier: 'standard' }; },
    async lookupActiveCapabilityGrants() { return []; },
    async reserveRateLimit() { return { count: 1, allowed: true }; },
    async countOpenDeliveries() { return 0; },
    async persistAcceptedEnvelope(row) { return { message_id: row.envelope.message_id, duplicate: false }; }
  };
  const server = createRelayServer({ registry: new Map([['ep_codex', withKeys({ owner_id: 'usr_codex_owner', status: 'active', key_id: 'key_01JEXAMPLE', public_key: publicKey })]]), repository, stream, now: new Date('2026-08-13T12:01:00Z') });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  await new Promise((resolve, reject) => { const request = http.request({ port, method: 'POST', path: '/v1/envelopes' }, (response) => { response.resume(); response.on('end', resolve); }); request.on('error', reject); request.end(JSON.stringify(envelope)); });
  await new Promise((resolve) => server.close(resolve));
  assert.deepEqual(notifications, [{ endpointId: 'ep_claude', messageId: 'msg_01JEXAMPLE' }]);
});

test('HTTP relay pushes the sender a delivered receipt via stream.notifyReceipt at accept time', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const envelope = JSON.parse(fs.readFileSync(new URL('../../contracts/v1/envelope.example.json', import.meta.url)));
  envelope.created_at = '2026-08-13T12:00:00.000Z'; envelope.expires_at = '2026-08-14T00:00:00.000Z'; envelope.recipient.endpoint_id = 'ep_claude'; envelope.signature.value = crypto.sign(null, signedBytes(envelope), privateKey).toString('base64url');
  const receipts = [];
  const stream = { notify() { return true; }, notifyReceipt: (endpointId, receipt) => { receipts.push({ endpointId, receipt }); return true; } };
  const repository = {
    async withTransaction(fn) { return fn(null); },
    async lookupIdempotency() { return null; },
    async lookupAcceptedMessageId() { return null; }, async lookupTaskRequest() { return null; },
    async lookupCapabilityRegistration(capability) { return { capability, namespace: capability.split('/')[0], risk_tier: 'standard' }; },
    async lookupActiveCapabilityGrants() { return []; },
    async reserveRateLimit() { return { count: 1, allowed: true }; },
    async countOpenDeliveries() { return 0; },
    async persistAcceptedEnvelope(row) { return { message_id: row.envelope.message_id, duplicate: false }; }
  };
  const server = createRelayServer({ registry: new Map([['ep_codex', withKeys({ owner_id: 'usr_codex_owner', status: 'active', key_id: 'key_01JEXAMPLE', public_key: publicKey })]]), repository, stream, now: new Date('2026-08-13T12:01:00Z') });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  await new Promise((resolve, reject) => { const request = http.request({ port, method: 'POST', path: '/v1/envelopes' }, (response) => { response.resume(); response.on('end', resolve); }); request.on('error', reject); request.end(JSON.stringify(envelope)); });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].endpointId, envelope.sender.endpoint_id);
  assert.equal(receipts[0].receipt.message_id, 'msg_01JEXAMPLE');
  assert.equal(receipts[0].receipt.delivery_id, 'del_msg_01JEXAMPLE');
  assert.equal(receipts[0].receipt.state, 'delivered');
  assert.equal(receipts[0].receipt.at, envelope.created_at);
});

test('HTTP relay suppresses duplicate notification when persistence detects a concurrent race', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const envelope = JSON.parse(fs.readFileSync(new URL('../../contracts/v1/envelope.example.json', import.meta.url)));
  envelope.created_at = '2026-08-13T12:00:00.000Z'; envelope.expires_at = '2026-08-14T00:00:00.000Z'; envelope.recipient.endpoint_id = 'ep_claude';
  envelope.signature.value = crypto.sign(null, signedBytes(envelope), privateKey).toString('base64url');
  const notifications = [];
  const repository = {
    async withTransaction(fn) { return fn(null); },
    async lookupIdempotency() { return null; },
    async lookupAcceptedMessageId() { return null; }, async lookupTaskRequest() { return null; },
    async lookupCapabilityRegistration(capability) { return { capability, namespace: capability.split('/')[0], risk_tier: 'standard' }; },
    async lookupActiveCapabilityGrants() { return []; },
    async reserveRateLimit() { return { count: 1, allowed: true }; },
    async countOpenDeliveries() { return 0; },
    async persistAcceptedEnvelope() { return { message_id: 'msg_won_the_race', duplicate: true }; }
  };
  const server = createRelayServer({
    registry: new Map([['ep_codex', withKeys({ owner_id: 'usr_codex_owner', status: 'active', key_id: 'key_01JEXAMPLE', public_key: publicKey })]]),
    repository, stream: { notify(...args) { notifications.push(args); } }, now: new Date('2026-08-13T12:01:00Z')
  });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const result = await request(port, { method: 'POST', path: '/v1/envelopes', body: envelope });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 202);
  assert.equal(result.body.message_id, 'msg_won_the_race');
  assert.equal(result.body.duplicate, true);
  assert.deepEqual(notifications, []);
});

test('ack route uses persistent acknowledgeDelivery when the repository supports it, and replays idempotently', async () => {
  const calls = [];
  const repository = {
    async acknowledgeDelivery({ deliveryId, endpointId }) {
      calls.push([deliveryId, endpointId]);
      return calls.length === 1 ? { duplicate: false, delivery: { state: 'acknowledged' } } : { duplicate: true, acknowledged_at: '2026-08-13T12:00:00Z' };
    }
  };
  const server = createRelayServer({ repository, authenticate: async () => ({ endpoint_id: 'ep_claude' }) });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const first = await request(port, { method: 'POST', path: '/v1/deliveries/del_1/ack' });
  const replay = await request(port, { method: 'POST', path: '/v1/deliveries/del_1/ack' });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(first.status, 204); assert.equal(replay.status, 204);
  assert.deepEqual(calls, [['del_1', 'ep_claude'], ['del_1', 'ep_claude']]);
});

test('ack route surfaces a conflicting acknowledgement as 409', async () => {
  const repository = { async acknowledgeDelivery() { throw Object.assign(new Error('Delivery already acknowledged by a different endpoint'), { code: 'DELIVERY_UNAVAILABLE' }); } };
  const server = createRelayServer({ repository, authenticate: async () => ({ endpoint_id: 'ep_other' }) });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const result = await request(port, { method: 'POST', path: '/v1/deliveries/del_1/ack' });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 409); assert.equal(result.body.code, 'DELIVERY_UNAVAILABLE');
});

test('authenticated inbox route returns only principal deliveries and acknowledges them', async () => {
  const calls = [];
  const repository = {
    async listInbox(endpointId, since) { calls.push(['list', endpointId, since]); return [{ delivery_id: 'del_1', message_id: 'msg_1' }]; },
    async getDelivery(deliveryId, endpointId) { calls.push(['get', deliveryId, endpointId]); return { delivery_id: deliveryId, recipient_endpoint_id: endpointId, state: 'delivered', attempts: 1 }; },
    async transitionDelivery(deliveryId, endpointId, state, { next }) { calls.push(['transition', deliveryId, endpointId, state, next.state]); return next; }
  };
  const server = createRelayServer({ repository, authenticate: async () => ({ endpoint_id: 'ep_claude' }) });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const get = await request(port, { method: 'GET', path: '/v1/inbox?since=cursor_1' });
  const ack = await request(port, { method: 'POST', path: '/v1/deliveries/del_1/ack' });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(get.status, 200); assert.deepEqual(get.body.items, [{ delivery_id: 'del_1', message_id: 'msg_1' }]);
  assert.equal(ack.status, 204); assert.deepEqual(calls, [['list', 'ep_claude', 'cursor_1'], ['get', 'del_1', 'ep_claude'], ['transition', 'del_1', 'ep_claude', 'acknowledged', 'acknowledged']]);
});

test('inbox route passes the principal owner_id through to listInbox for viewer-scoped sender_unverified', async () => {
  const calls = [];
  const repository = { async listInbox(endpointId, since, viewerOwnerId) { calls.push([endpointId, since, viewerOwnerId]); return [{ delivery_id: 'del_1', message_id: 'msg_1', sender_unverified: true }]; } };
  const server = createRelayServer({ repository, authenticate: async () => ({ endpoint_id: 'ep_claude', owner_id: 'usr_claude_owner' }) });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const get = await request(port, { method: 'GET', path: '/v1/inbox' });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(get.status, 200);
  assert.deepEqual(calls, [['ep_claude', '', 'usr_claude_owner']]);
  assert.equal(get.body.items[0].sender_unverified, true);
});

test('inbox route returns 503 DATABASE_UNAVAILABLE when repository.listInbox throws', async () => {
  const logged = [];
  const repository = { async listInbox() { throw new Error('connection terminated'); } };
  const logger = { error: (...args) => logged.push(args) };
  const server = createRelayServer({ repository, logger, authenticate: async () => ({ endpoint_id: 'ep_claude' }) });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const get = await request(port, { method: 'GET', path: '/v1/inbox' });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(get.status, 503);
  assert.equal(get.body.code, 'DATABASE_UNAVAILABLE');
  assert.equal(typeof get.body.request_id, 'string');
  assert.equal(logged.length, 1);
  assert.equal(logged[0][0], 'inbox read failed');
});

test('POST /v1/endpoint-acknowledgements records an acknowledgement scoped to the authenticated viewer', async () => {
  const calls = [];
  const repository = { async acknowledgeEndpoint({ viewerOwnerId, acknowledgedEndpointId }) { calls.push([viewerOwnerId, acknowledgedEndpointId]); return { viewer_owner_id: viewerOwnerId, acknowledged_endpoint_id: acknowledgedEndpointId, acknowledged_at: '2026-08-16T00:00:00.000Z' }; } };
  const server = createRelayServer({ repository, authenticate: async () => ({ endpoint_id: 'ep_claude', owner_id: 'usr_claude_owner' }) });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const result = await request(port, { method: 'POST', path: '/v1/endpoint-acknowledgements', body: { acknowledged_endpoint_id: 'ep_codex' } });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 201);
  assert.deepEqual(calls, [['usr_claude_owner', 'ep_codex']]);
  assert.equal(result.body.acknowledgement.acknowledged_endpoint_id, 'ep_codex');
});

test('POST /v1/endpoint-acknowledgements rejects a body missing acknowledged_endpoint_id', async () => {
  const server = createRelayServer({ repository: {}, authenticate: async () => ({ endpoint_id: 'ep_claude', owner_id: 'usr_claude_owner' }) });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const result = await request(port, { method: 'POST', path: '/v1/endpoint-acknowledgements', body: {} });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'INVALID_ENVELOPE');
});

test('POST /v1/endpoint-acknowledgements returns 503 when the repository does not support acknowledgements', async () => {
  const server = createRelayServer({ repository: {}, authenticate: async () => ({ endpoint_id: 'ep_claude', owner_id: 'usr_claude_owner' }) });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const result = await request(port, { method: 'POST', path: '/v1/endpoint-acknowledgements', body: { acknowledged_endpoint_id: 'ep_codex' } });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 503);
});

test('ack route pushes an acknowledged receipt to the sender via stream.notifyReceipt', async () => {
  const receipts = [];
  const repository = {
    async acknowledgeDelivery({ deliveryId }) { return { delivery_id: deliveryId, message_id: 'msg_1' }; },
    async lookupMessageSender(messageId) { return messageId === 'msg_1' ? { endpoint_id: 'ep_codex' } : null; },
    async lookupEnvelopeStreamSequence(messageId) { return messageId === 'msg_1' ? 31n : null; },
  };
  const stream = { notifyReceipt: (endpointId, receipt) => { receipts.push({ endpointId, receipt }); return true; } };
  const server = createRelayServer({ repository, stream, authenticate: async () => ({ endpoint_id: 'ep_claude' }), now: new Date('2026-08-16T00:00:00.000Z') });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const ack = await request(port, { method: 'POST', path: '/v1/deliveries/del_1/ack' });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(ack.status, 204);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].endpointId, 'ep_codex');
  assert.equal(receipts[0].receipt.state, 'acknowledged');
  assert.equal(receipts[0].receipt.delivery_id, 'del_1');
  assert.equal(receipts[0].receipt.streamSeq, 31n);
});

test('authenticated delivery route rejects invalid processing state', async () => {
  const server = createRelayServer({ repository: {}, authenticate: async () => ({ endpoint_id: 'ep_claude' }) });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const result = await request(port, { method: 'POST', path: '/v1/deliveries/del_1/processing', body: { state: 'unknown_state' } });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 400); assert.equal(result.body.code, 'INVALID_ENVELOPE');
});

test('authenticated delivery route transitions acknowledged delivery to processing_failed with reason and pushes receipt', async () => {
  const receipts = [];
  const transitions = [];
  const repository = {
    async getDelivery(deliveryId, endpointId) {
      return { delivery_id: deliveryId, recipient_endpoint_id: endpointId, message_id: 'msg_ack_fail', state: 'acknowledged', attempts: 0 };
    },
    async transitionDelivery(deliveryId, endpointId, state, { next }) {
      transitions.push({ deliveryId, endpointId, state, next });
      return next;
    },
    async lookupMessageSender(messageId) {
      return messageId === 'msg_ack_fail' ? { endpoint_id: 'ep_codex' } : null;
    },
    async lookupEnvelopeStreamSequence(messageId) { return messageId === 'msg_ack_fail' ? 32n : null; },
  };
  const stream = { notifyReceipt: (endpointId, receipt) => { receipts.push({ endpointId, receipt }); return true; } };
  const server = createRelayServer({ repository, stream, authenticate: async () => ({ endpoint_id: 'ep_claude' }), now: new Date('2026-08-16T00:00:00.000Z') });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const result = await request(port, {
    method: 'POST',
    path: '/v1/deliveries/del_1/processing',
    body: { state: 'processing_failed', reason: 'task runner timed out' }
  });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 204);
  assert.equal(transitions.length, 1);
  assert.equal(transitions[0].next.state, 'processing_failed');
  assert.equal(transitions[0].next.failure_reason, 'task runner timed out');
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].endpointId, 'ep_codex');
  assert.equal(receipts[0].receipt.state, 'processing_failed');
  assert.equal(receipts[0].receipt.streamSeq, 32n);
});

test('authenticated approval challenge route returns public metadata only', async () => {
  const challenges = new Map();
  const server = createRelayServer({
    relayOrigin: 'https://relay.example', approvalChallenges: challenges,
    authenticate: async () => ({ endpoint_id: 'ep_codex' })
  });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const result = await request(port, { method: 'POST', path: '/v1/approval-challenges', body: { action_hash: 'sha256:abc', callback_url: 'http://127.0.0.1:4567/callback' } });
  const rejected = await request(port, { method: 'POST', path: '/v1/approval-challenges', body: { action_hash: 'sha256:abc', callback_url: 'http://evil.example/callback' } });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 201);
  assert.equal(result.body.code, 'OK');
  assert.equal(result.body.approval_url.startsWith('https://relay.example/approve?'), true);
  assert.equal(Object.hasOwn(result.body, 'token'), false);
  assert.equal(challenges.get(result.body.challenge_id).endpointId, 'ep_codex');
  assert.equal(rejected.status, 400); assert.equal(rejected.body.code, 'APPROVAL_REQUIRED');
});

test('POST /v1/approval-challenges rejects unsafe callback URLs and accepts localhost HTTPS callbacks', async () => {
  const challenges = new Map();
  const server = createRelayServer({
    relayOrigin: 'https://relay.example', approvalChallenges: challenges,
    authenticate: async () => ({ endpoint_id: 'ep_codex' })
  });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  try {
    for (const callback_url of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      '/callback',
      'callback',
      'http://[invalid',
      'not a url',
      'http://evil.example/callback',
      'https://evil.example/callback'
    ]) {
      const res = await request(port, { method: 'POST', path: '/v1/approval-challenges', body: { action_hash: 'sha256:abc', callback_url } });
      assert.equal(res.status, 400, callback_url);
      assert.equal(res.body.code, 'APPROVAL_REQUIRED', callback_url);
    }
    assert.equal(challenges.size, 0);

    for (const callback_url of [
      'https://127.0.0.1:4567/callback',
      'https://localhost/cb',
      'https://[::1]:8443/cb'
    ]) {
      const res = await request(port, { method: 'POST', path: '/v1/approval-challenges', body: { action_hash: 'sha256:abc', callback_url } });
      assert.equal(res.status, 201, callback_url);
      assert.equal(res.body.code, 'OK', callback_url);
    }
    assert.equal(challenges.size, 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('approval challenge rejects structured body.action (cannot authorize envelopes)', async () => {
  const challenges = new Map();
  const server = createRelayServer({ relayOrigin: 'https://relay.example', approvalChallenges: challenges, authenticate: async () => ({ endpoint_id: 'ep_codex' }) });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const action = { action_type: 'tool.invoke', target: 'calendar:event-1', requested_capabilities: ['calendar/read'], arguments: {}, contract_version: 'sigil.connector/v1' };
  const withMismatch = await request(port, { method: 'POST', path: '/v1/approval-challenges', body: { action, action_hash: 'sha256:wrong', callback_url: 'http://127.0.0.1:4567/callback' } });
  const withActionOnly = await request(port, { method: 'POST', path: '/v1/approval-challenges', body: { action, callback_url: 'http://127.0.0.1:4567/callback' } });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(withMismatch.status, 400);
  assert.equal(withMismatch.body.code, 'INVALID_ACTION');
  assert.equal(withActionOnly.status, 400);
  assert.equal(withActionOnly.body.code, 'INVALID_ACTION');
  assert.equal(challenges.size, 0);
});

test('approval challenge route bounds pending approval queue', async () => {
  const challenges = new Map([['existing', { used: false }]]);
  const server = createRelayServer({ relayOrigin: 'https://relay.example', approvalChallenges: challenges, maxPendingApprovals: 1, authenticate: async () => ({ endpoint_id: 'ep_codex' }) });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const result = await request(port, { method: 'POST', path: '/v1/approval-challenges', body: { action_hash: 'sha256:abc', callback_url: 'http://127.0.0.1:4567/callback' } }); await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 429); assert.equal(result.body.code, 'RATE_LIMITED');
});

test('approval assertion route verifies credential server-side and is single-use', async () => {
  const challenges = new Map();
  const server = createRelayServer({
    relayOrigin: 'https://relay.example', rpId: 'relay.example', approvalChallenges: challenges,
    authenticate: async () => ({ endpoint_id: 'ep_codex' }),
    lookupHumanCredential: async (credentialId) => ({ credentialId, endpointId: 'ep_codex', humanId: 'usr_1', type: 'webauthn', status: 'active' }),
    verifyAssertion: async () => true
  });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const created = await request(port, { method: 'POST', path: '/v1/approval-challenges', body: { action_hash: 'sha256:abc', callback_url: 'http://127.0.0.1:4567/callback' } });
  const challenge = challenges.get(created.body.challenge_id);
  // Origin and the user-verified flag come from the WebAuthn data, not the body (#255).
  const assertion = {
    credential_id: 'cred_1', challenge: challenge.id, actionHash: 'sha256:abc', endpointId: 'ep_codex',
    clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: challenge.webauthnChallenge, origin: 'https://relay.example' })).toString('base64url'),
    authenticatorData: Buffer.concat([Buffer.alloc(32), Buffer.from([0x05, 0, 0, 0, 1])]).toString('base64url'),
  };
  const verified = await request(port, { method: 'POST', path: `/v1/approval-challenges/${challenge.id}/assertion`, body: assertion });
  const replay = await request(port, { method: 'POST', path: `/v1/approval-challenges/${challenge.id}/assertion`, body: assertion });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(verified.status, 200); assert.equal(verified.body.actorId, 'usr_1');
  assert.equal(replay.status, 409); assert.equal(replay.body.code, 'APPROVAL_EXPIRED');
});

test('approval assertion route accepts a correctly signed default WebAuthn assertion', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const challenges = new Map();
  const server = createRelayServer({ relayOrigin: 'https://relay.example', rpId: 'relay.example', approvalChallenges: challenges, authenticate: async () => ({ endpoint_id: 'ep_codex' }), lookupHumanCredential: async (credentialId) => ({ credentialId, endpointId: 'ep_codex', humanId: 'usr_1', type: 'webauthn', status: 'active', publicKey }) });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const created = await request(port, { method: 'POST', path: '/v1/approval-challenges', body: { action_hash: 'sha256:abc', callback_url: 'http://127.0.0.1:4567/callback' } });
  const challenge = challenges.get(created.body.challenge_id);
  const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: challenge.webauthnChallenge, origin: 'https://relay.example' })).toString('base64url');
  const authenticatorData = Buffer.concat([crypto.createHash('sha256').update('relay.example').digest(), Buffer.from([0x05, 0, 0, 0, 1])]).toString('base64url');
  const signedBytes = Buffer.concat([Buffer.from(authenticatorData, 'base64url'), crypto.createHash('sha256').update(Buffer.from(clientDataJSON, 'base64url')).digest()]);
  const signature = crypto.sign(null, signedBytes, privateKey).toString('base64url');
  const result = await request(port, { method: 'POST', path: `/v1/approval-challenges/${challenge.id}/assertion`, body: { credential_id: 'cred_1', challenge: challenge.id, actionHash: 'sha256:abc', origin: 'https://relay.example', rpId: 'relay.example', userVerified: true, endpointId: 'ep_codex', clientDataJSON, authenticatorData, signature } });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 200); assert.equal(result.body.actorId, 'usr_1');
});

async function approvalPagePost({ flags = 0x05, origin = 'https://relay.example' } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const challenges = new Map();
  const server = createRelayServer({ relayOrigin: 'https://relay.example', rpId: 'relay.example', approvalChallenges: challenges, authenticate: async () => ({ endpoint_id: 'ep_codex' }), lookupHumanCredential: async (credentialId) => ({ credentialId, endpointId: 'ep_codex', humanId: 'usr_1', type: 'webauthn', status: 'active', publicKey }) });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  try {
    const created = await request(port, { method: 'POST', path: '/v1/approval-challenges', body: { action_hash: 'sha256:abc', callback_url: 'http://127.0.0.1:4567/callback' } });
    const challenge = challenges.get(created.body.challenge_id);
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: challenge.webauthnChallenge, origin })).toString('base64url');
    const authenticatorData = Buffer.concat([crypto.createHash('sha256').update('relay.example').digest(), Buffer.from([flags, 0, 0, 0, 1])]).toString('base64url');
    const signedBytes = Buffer.concat([Buffer.from(authenticatorData, 'base64url'), crypto.createHash('sha256').update(Buffer.from(clientDataJSON, 'base64url')).digest()]);
    const signature = crypto.sign(null, signedBytes, privateKey).toString('base64url');
    // Exactly the four fields the /approve page posts (approval-ui.mjs).
    return await request(port, { method: 'POST', path: `/v1/approval-challenges/${challenge.id}/assertion`, body: { credential_id: 'cred_1', client_data_json: clientDataJSON, authenticator_data: authenticatorData, signature } });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('approval assertion route accepts the payload the /approve page posts', async () => {
  const result = await approvalPagePost();
  assert.equal(result.status, 200); assert.equal(result.body.actorId, 'usr_1');
});

test('approval page payload without the user-verified flag is rejected', async () => {
  const result = await approvalPagePost({ flags: 0x01 });
  assert.notEqual(result.status, 200); assert.equal(result.body.code, 'APPROVAL_REQUIRED');
});

test('approval page payload signed for another origin is rejected', async () => {
  const result = await approvalPagePost({ origin: 'https://evil.example' });
  assert.notEqual(result.status, 200); assert.equal(result.body.code, 'APPROVAL_REQUIRED');
});

test('approval assertion route accepts a correctly signed ES256 assertion', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const challenges = new Map();
  const server = createRelayServer({ relayOrigin: 'https://relay.example', rpId: 'relay.example', approvalChallenges: challenges, authenticate: async () => ({ endpoint_id: 'ep_codex' }), lookupHumanCredential: async (credentialId) => ({ credentialId, endpointId: 'ep_codex', humanId: 'usr_1', type: 'webauthn', algorithm: 'ES256', status: 'active', publicKey }) });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const created = await request(port, { method: 'POST', path: '/v1/approval-challenges', body: { action_hash: 'sha256:abc', callback_url: 'http://127.0.0.1:4567/callback' } });
  const challenge = challenges.get(created.body.challenge_id);
  const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: challenge.webauthnChallenge, origin: 'https://relay.example' })).toString('base64url');
  const authenticatorData = Buffer.concat([crypto.createHash('sha256').update('relay.example').digest(), Buffer.from([0x05, 0, 0, 0, 1])]).toString('base64url');
  const signedBytes = Buffer.concat([Buffer.from(authenticatorData, 'base64url'), crypto.createHash('sha256').update(Buffer.from(clientDataJSON, 'base64url')).digest()]);
  const signature = crypto.sign('sha256', signedBytes, privateKey).toString('base64url');
  const result = await request(port, { method: 'POST', path: `/v1/approval-challenges/${challenge.id}/assertion`, body: { credential_id: 'cred_1', challenge: challenge.id, actionHash: 'sha256:abc', origin: 'https://relay.example', rpId: 'relay.example', userVerified: true, endpointId: 'ep_codex', clientDataJSON, authenticatorData, signature } });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 200); assert.equal(result.body.actorId, 'usr_1');
});

test('approval assertion route rejects unsigned assertion without injected verifier', async () => {
  const challenges = new Map();
  const server = createRelayServer({ relayOrigin: 'https://relay.example', rpId: 'relay.example', approvalChallenges: challenges, authenticate: async () => ({ endpoint_id: 'ep_codex' }), lookupHumanCredential: async (credentialId) => ({ credentialId, endpointId: 'ep_codex', humanId: 'usr_1', type: 'webauthn', status: 'active', publicKey: 'not-a-key' }) });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const created = await request(port, { method: 'POST', path: '/v1/approval-challenges', body: { action_hash: 'sha256:abc', callback_url: 'http://127.0.0.1:4567/callback' } });
  const challenge = challenges.get(created.body.challenge_id);
  const result = await request(port, { method: 'POST', path: `/v1/approval-challenges/${challenge.id}/assertion`, body: { credential_id: 'cred_1', challenge: challenge.id, actionHash: 'sha256:abc', origin: 'https://relay.example', rpId: 'relay.example', userVerified: true, endpointId: 'ep_codex', signedData: 'ZmFrZQ', signature: 'ZmFrZQ' } });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 409); assert.equal(result.body.code, 'APPROVAL_REQUIRED');
});

test('authenticated credential enrollment persists parsed attestation key', async () => {
  const saved = [];
  const server = createRelayServer({ authenticate: async () => ({ endpoint_id: 'ep_codex', human_id: 'usr_1' }), repository: { async registerHumanCredential(row) { saved.push(row); } } });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const result = await request(port, { method: 'POST', path: '/v1/webauthn/credentials', body: { attestation_object: 'bad' } });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 400);
  assert.equal(saved.length, 0);
});

test('credential enrollment rejects oversized request bodies', async () => {
  const server = createRelayServer({ authenticate: async () => ({ endpoint_id: 'ep_codex', human_id: 'usr_1' }), repository: { async registerHumanCredential() { throw new Error('must not persist'); } } });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const result = await request(port, { method: 'POST', path: '/v1/webauthn/credentials', body: { attestation_object: 'x'.repeat(1024 * 1024 + 1) } });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 413); assert.equal(result.body.code, 'REQUEST_TOO_LARGE');
});

test('envelope and delivery routes reject oversized request bodies', async () => {
  const server = createRelayServer({
    authenticate: async () => ({ endpoint_id: 'ep_codex' }),
    repository: { async getDelivery() { throw new Error('must not read'); } }
  });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const oversized = 'x'.repeat(1024 * 1024 + 1);
  const envelope = await request(port, { method: 'POST', path: '/v1/envelopes', body: oversized });
  const delivery = await request(port, { method: 'POST', path: '/v1/deliveries/del_1/processing', body: oversized });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(envelope.status, 413); assert.equal(envelope.body.code, 'REQUEST_TOO_LARGE');
  assert.equal(delivery.status, 413); assert.equal(delivery.body.code, 'REQUEST_TOO_LARGE');
});

test('credential enrollment persists attested ID and rejects spoofed ID', async () => {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const rawKey = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const cose = cborMap([[1, cborInt(1)], [3, cborInt(-8)], [-1, cborInt(6)], [-2, cborBytes(rawKey)]]);
  const authData = Buffer.concat([crypto.randomBytes(32), Buffer.from([0x41, 0, 0, 0, 1]), crypto.randomBytes(16), Buffer.from([0, 4]), Buffer.from('cred'), cose, Buffer.from([0])]);
  const text = (value) => Buffer.concat([Buffer.from([0x60 + value.length]), Buffer.from(value)]);
  const attestation = cborMap([['fmt', text('none')], ['authData', cborBytes(authData)], ['attStmt', Buffer.from([0xa0])]]).toString('base64url');
  const parsed = parseAttestationObject(attestation);
  assert.ok(parsed, attestation);
  const saved = []; const server = createRelayServer({ authenticate: async () => ({ endpoint_id: 'ep_codex', human_id: 'usr_1' }), repository: { async registerHumanCredential(row) { saved.push(row); } } });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const ok = await request(port, { method: 'POST', path: '/v1/webauthn/credentials', body: { attestation_object: attestation } });
  const bad = await request(port, { method: 'POST', path: '/v1/webauthn/credentials', body: { attestation_object: attestation, credential_id: 'spoofed' } });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(ok.status, 201, JSON.stringify(ok.body)); assert.equal(ok.body.credential_id, Buffer.from('cred').toString('base64url')); assert.equal(saved[0].credentialId, ok.body.credential_id);
  assert.equal(bad.status, 409); assert.equal(bad.body.code, 'INVALID_ATTESTATION');
});

test('authenticated routes reject missing principal', async () => {
  const server = createRelayServer({ authenticate: async () => null });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const result = await request(port, { method: 'GET', path: '/v1/inbox' });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 401); assert.equal(result.body.code, 'UNAUTHENTICATED');
});

test('GET /v1/audit requires conversation_id and membership, then returns the conversation timeline', async () => {
  const calls = [];
  const repository = {
    async isConversationMember(endpointId, conversationId) { calls.push(['isConversationMember', endpointId, conversationId]); return conversationId === 'conv_1'; },
    async listAuditEventsForConversation(conversationId) { calls.push(['listAuditEventsForConversation', conversationId]); return [{ event_id: 'audit_1', event_type: 'delivery.acknowledged' }]; }
  };
  const server = createRelayServer({ repository, authenticate: async () => ({ endpoint_id: 'ep_claude' }) });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const missingParam = await request(port, { method: 'GET', path: '/v1/audit' });
  const notMember = await request(port, { method: 'GET', path: '/v1/audit?conversation_id=conv_2' });
  const ok = await request(port, { method: 'GET', path: '/v1/audit?conversation_id=conv_1' });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(missingParam.status, 400); assert.equal(missingParam.body.code, 'INVALID_ENVELOPE');
  assert.equal(notMember.status, 403); assert.equal(notMember.body.code, 'ROUTE_NOT_AUTHORIZED');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.code, 'OK');
  assert.deepEqual(ok.body.events, [{ event_id: 'audit_1', event_type: 'delivery.acknowledged' }]);
  assert.deepEqual(calls, [['isConversationMember', 'ep_claude', 'conv_2'], ['isConversationMember', 'ep_claude', 'conv_1'], ['listAuditEventsForConversation', 'conv_1']]);
});

test('POST /v1/directory/invites requires an authenticated human context', async () => {
  const { server, baseUrl } = await startServer({ authenticate: async () => ({ endpoint_id: 'ep_a' }) });
  try {
    const response = await request(baseUrl, 'POST', '/v1/directory/invites', {});
    assert.equal(response.status, 403);
    assert.equal(response.body.code, 'HUMAN_CONTEXT_REQUIRED');
  } finally { server.close(); }
});

test('POST /v1/directory/invites issues a code once', async () => {
  const repository = { createDirectoryInvite: async () => ({ invite_id: 'invite_1', code: 'plaintext-code', expires_at: '2026-08-22T00:00:00Z' }), recordAuditEvent: async () => {} };
  const { server, baseUrl } = await startServer({ authenticate: async () => ({ endpoint_id: 'ep_a', human_id: 'usr_a' }), repository, relayOrigin: 'https://relay.local' });
  try {
    const response = await request(baseUrl, 'POST', '/v1/directory/invites', {});
    assert.equal(response.status, 201);
    assert.equal(response.body.code, 'OK');
    assert.equal(response.body.invite.code, 'plaintext-code');
  } finally { server.close(); }
});

test('POST /v1/directory/invites/redeem maps INVITE_UNAVAILABLE to a generic 404', async () => {
  const repository = { redeemDirectoryInvite: async () => { throw Object.assign(new Error('Invite code is invalid or expired'), { code: 'INVITE_UNAVAILABLE' }); } };
  const { server, baseUrl } = await startServer({ authenticate: async () => ({ endpoint_id: 'ep_b', human_id: 'usr_b' }), repository });
  try {
    const response = await request(baseUrl, 'POST', '/v1/directory/invites/redeem', { code: 'wrong' });
    assert.equal(response.status, 404);
    assert.equal(response.body.code, 'INVITE_UNAVAILABLE');
  } finally { server.close(); }
});

test('POST /v1/directory/links/:linkId/confirm requires human context and forwards actor mismatch', async () => {
  const repository = { confirmDirectoryLink: async () => { throw Object.assign(new Error('Confirming human is not a party to this link'), { code: 'CONFIRMATION_ACTOR_MISMATCH' }); } };
  const { server, baseUrl } = await startServer({ authenticate: async () => ({ endpoint_id: 'ep_c', human_id: 'usr_c' }), repository });
  try {
    const response = await request(baseUrl, 'POST', '/v1/directory/links/link_1/confirm', {});
    assert.equal(response.status, 403);
    assert.equal(response.body.code, 'CONFIRMATION_ACTOR_MISMATCH');
  } finally { server.close(); }
});

test('POST /v1/directory/links/:linkId/revoke succeeds for either party', async () => {
  const repository = { revokeDirectoryLink: async () => ({ link_id: 'link_1', status: 'revoked' }), recordAuditEvent: async () => {} };
  const { server, baseUrl } = await startServer({ authenticate: async () => ({ endpoint_id: 'ep_a', human_id: 'usr_a' }), repository });
  try {
    const response = await request(baseUrl, 'POST', '/v1/directory/links/link_1/revoke', {});
    assert.equal(response.status, 200);
    assert.equal(response.body.link.status, 'revoked');
  } finally { server.close(); }
});

test('POST /v1/directory/invites is rate-limited per issuing endpoint/human', async () => {
  const reservations = [];
  const repository = {
    createDirectoryInvite: async () => ({ invite_id: 'invite_1', code: 'x', expires_at: '2026-08-22T00:00:00Z' }),
    reserveRateLimit: async (scopeKind, scopeId) => { reservations.push({ scopeKind, scopeId }); return { count: 21, allowed: false }; },
    recordAuditEvent: async () => {}
  };
  const { server, baseUrl } = await startServer({ authenticate: async () => ({ endpoint_id: 'ep_a', human_id: 'usr_a' }), repository });
  try {
    const response = await request(baseUrl, 'POST', '/v1/directory/invites', {});
    assert.equal(response.status, 429);
    assert.equal(response.body.code, 'RATE_LIMITED');
    assert.equal(reservations[0].scopeKind, 'directory_invite_create');
  } finally { server.close(); }
});

test('POST /v1/directory/invites is reachable under the CLI\'s real bearer authenticator, with human_id resolved from the registry', async () => {
  const repository = { createDirectoryInvite: async () => ({ invite_id: 'invite_1', code: 'plaintext-code', expires_at: '2026-08-22T00:00:00Z' }), recordAuditEvent: async () => {} };
  const tokenHashes = new Map([[hashBearerToken('token_a'), 'ep_a']]);
  const registry = new Map([['ep_a', { owner_id: 'usr_a', endpoint_id: 'ep_a', kind: 'human', status: 'active' }]]);
  const { server, baseUrl } = await startServer({ tokenHashes, registry, repository });
  try {
    const url = new URL(baseUrl);
    const response = await new Promise((resolve, reject) => {
      const req = http.request({ port: url.port, method: 'POST', path: '/v1/directory/invites', headers: { 'content-type': 'application/json', authorization: 'Bearer token_a' } }, (res) => {
        let text = ''; res.on('data', (chunk) => text += chunk); res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
      });
      req.on('error', reject); req.end('{}');
    });
    assert.equal(response.status, 201);
    assert.equal(response.body.code, 'OK');
  } finally { server.close(); }
});

test('POST /v1/directory/invites/redeem consumes quota on a guessed (invalid) code, not on infra failure', async () => {
  const reservations = [];
  const repository = {
    reserveRateLimit: async (scopeKind, scopeId) => { reservations.push({ scopeKind, scopeId }); return { count: 1, allowed: true }; },
    redeemDirectoryInvite: async () => { throw Object.assign(new Error('Invite code is invalid or expired'), { code: 'INVITE_UNAVAILABLE' }); }
  };
  const { server, baseUrl } = await startServer({ authenticate: async () => ({ endpoint_id: 'ep_b', human_id: 'usr_b' }), repository });
  try {
    await request(baseUrl, 'POST', '/v1/directory/invites/redeem', { code: 'guess' });
    assert.equal(reservations.length, 1);
    assert.equal(reservations[0].scopeKind, 'directory_invite_redeem');
  } finally { server.close(); }
});

test('a relay with --domain configured rejects a foreign-domain recipient with RECIPIENT_NOT_LOCAL', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const envelope = JSON.parse(fs.readFileSync(new URL('../../contracts/v1/envelope.example.json', import.meta.url)));
  envelope.created_at = '2026-08-25T12:00:00.000Z'; envelope.expires_at = '2026-08-25T13:00:00.000Z';
  envelope.recipient = { endpoint_id: 'ep_claude@other.example.com', owner_id: 'usr_claude_owner' };
  envelope.signature.value = crypto.sign(null, signedBytes(envelope), privateKey).toString('base64url');
  const server = createRelayServer({
    registry: new Map([['ep_codex', withKeys({ owner_id: 'usr_codex_owner', status: 'active', key_id: 'key_01JEXAMPLE', public_key: publicKey })]]),
    persist: () => {}, now: new Date('2026-08-25T12:01:00Z'), relayDomain: 'relay.example.com',
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const result = await request(port, { method: 'POST', path: '/v1/envelopes', body: envelope });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'RECIPIENT_NOT_LOCAL');
  assert.equal(result.body.details.recipientDomain, 'other.example.com');
  assert.equal(result.body.details.relayDomain, 'relay.example.com');
});

test('a relay with --domain configured rejects a bare recipient with MALFORMED_FEDERATED_ID', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const envelope = JSON.parse(fs.readFileSync(new URL('../../contracts/v1/envelope.example.json', import.meta.url)));
  envelope.created_at = '2026-08-25T12:00:00.000Z'; envelope.expires_at = '2026-08-25T13:00:00.000Z';
  envelope.recipient = { endpoint_id: 'ep_claude', owner_id: 'usr_claude_owner' };
  envelope.signature.value = crypto.sign(null, signedBytes(envelope), privateKey).toString('base64url');
  const server = createRelayServer({
    registry: new Map([['ep_codex', withKeys({ owner_id: 'usr_codex_owner', status: 'active', key_id: 'key_01JEXAMPLE', public_key: publicKey })]]),
    persist: () => {}, now: new Date('2026-08-25T12:01:00Z'), relayDomain: 'relay.example.com',
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const result = await request(port, { method: 'POST', path: '/v1/envelopes', body: envelope });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'MALFORMED_FEDERATED_ID');
});

test('a relay with no --domain still accepts a bare legacy recipient unchanged (regression)', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const envelope = JSON.parse(fs.readFileSync(new URL('../../contracts/v1/envelope.example.json', import.meta.url)));
  envelope.created_at = '2026-08-25T12:00:00.000Z'; envelope.expires_at = '2026-08-25T13:00:00.000Z';
  envelope.recipient = { endpoint_id: 'ep_claude', owner_id: 'usr_claude_owner' };
  envelope.signature.value = crypto.sign(null, signedBytes(envelope), privateKey).toString('base64url');
  const server = createRelayServer({
    registry: new Map([['ep_codex', withKeys({ owner_id: 'usr_codex_owner', status: 'active', key_id: 'key_01JEXAMPLE', public_key: publicKey })]]),
    persist: () => {}, now: new Date('2026-08-25T12:01:00Z'),
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const result = await request(port, { method: 'POST', path: '/v1/envelopes', body: envelope });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 202);
});

test('local-part case is significant: ep_Foo@x.com and ep_foo@x.com are distinct recipients through the real accept path', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const envelope = JSON.parse(fs.readFileSync(new URL('../../contracts/v1/envelope.example.json', import.meta.url)));
  envelope.created_at = '2026-08-25T12:00:00.000Z'; envelope.expires_at = '2026-08-25T13:00:00.000Z';
  envelope.recipient = { endpoint_id: 'ep_Foo@relay.example.com', owner_id: 'usr_claude_owner' };
  envelope.signature.value = crypto.sign(null, signedBytes(envelope), privateKey).toString('base64url');
  let persistedRecipient;
  const server = createRelayServer({
    registry: new Map([['ep_codex', withKeys({ owner_id: 'usr_codex_owner', status: 'active', key_id: 'key_01JEXAMPLE', public_key: publicKey })]]),
    persist: ({ envelope: accepted }) => { persistedRecipient = accepted.recipient.endpoint_id; },
    now: new Date('2026-08-25T12:01:00Z'), relayDomain: 'relay.example.com',
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const result = await request(port, { method: 'POST', path: '/v1/envelopes', body: envelope });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 202);
  // proves the exact-case string reached persistence unmodified -- a lowercased
  // "ep_foo@relay.example.com" here would silently merge two distinct endpoints.
  assert.equal(persistedRecipient, 'ep_Foo@relay.example.com');
});

function startServer({ authenticate, repository, relayOrigin, oidcIssuerAllowList = new Set(), tokenHashes, registry } = {}) {
  return new Promise((resolve) => {
    const server = createRelayServer({ authenticate, repository, relayOrigin, oidcIssuerAllowList, tokenHashes, registry, now: new Date('2026-08-22T00:00:00Z') });
    server.listen(0, () => {
      const { port } = server.address();
      const baseUrl = `http://127.0.0.1:${port}`;
      resolve({ server, baseUrl });
    });
  });
}

function request(portOrBaseUrl, methodOrOptions, path, body) {
  // Handle both signatures:
  // 1. (port, { method, path, body }) - original
  // 2. (baseUrl, method, path, body) - directory tests
  if (typeof portOrBaseUrl === 'string' && portOrBaseUrl.startsWith('http')) {
    // New signature: (baseUrl, method, path, body)
    const url = new URL(portOrBaseUrl);
    return new Promise((resolve, reject) => {
      const req = http.request({ port: parseInt(url.port, 10), method: methodOrOptions, path, headers: { 'content-type': 'application/json' } }, (response) => {
        let text = ''; response.on('data', (chunk) => text += chunk); response.on('end', () => resolve({ status: response.statusCode, body: text ? JSON.parse(text) : null }));
      });
      req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
    });
  }
  // Original signature: (port, { method, path, body })
  const { method, path: p, body: b } = methodOrOptions;
  return new Promise((resolve, reject) => {
    const req = http.request({ port: portOrBaseUrl, method, path: p, headers: { 'content-type': 'application/json' } }, (response) => {
      let text = ''; response.on('data', (chunk) => text += chunk); response.on('end', () => resolve({ status: response.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject); req.end(b ? (typeof b === 'string' ? b : JSON.stringify(b)) : undefined);
  });
}

function signedChallengeEnvelope(keys, overrides = {}) {
  const envelope = {
    protocol: 'sigil/1', message_id: 'msg_gated_1', conversation_id: 'conv_gated', message_type: 'chat.message',
    sender: { endpoint_id: 'ep_codex', owner_id: 'usr_chris' }, recipient: { endpoint_id: 'ep_claude' },
    body: { text: 'run the gated tool' }, context_refs: [], capabilities: ['sigil.approval/request'], correlation_id: null,
    idempotency_key: 'idem_gated_1', created_at: new Date(Date.now() - 60_000).toISOString(), expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    signature: { algorithm: 'Ed25519', key_id: 'key_codex', value: '' }, ...overrides,
  };
  envelope.signature.value = crypto.sign(null, signedBytes(envelope), keys.privateKey).toString('base64url');
  return envelope;
}

test('approval challenge with an envelope stores the verified envelope and binds its canonical hash', async () => {
  const keys = crypto.generateKeyPairSync('ed25519');
  const registry = new Map([['ep_codex', withKeys({ owner_id: 'usr_chris', status: 'active', key_id: 'key_codex', public_key: keys.publicKey })]]);
  const challenges = new Map();
  const server = createRelayServer({ relayOrigin: 'https://relay.example', approvalChallenges: challenges, registry, authenticate: async () => ({ endpoint_id: 'ep_codex' }) });
  await new Promise((resolve) => server.listen(0, resolve)); const { port } = server.address();
  const callback = 'http://127.0.0.1:4567/callback';
  const post = (body) => request(port, { method: 'POST', path: '/v1/approval-challenges', body: { callback_url: callback, ...body } });
  const envelope = signedChallengeEnvelope(keys);
  const hash = crypto.createHash('sha256').update(signedBytes(envelope)).digest('hex');

  const created = await post({ envelope });
  const createdWithHash = await post({ envelope, action_hash: `sha256:${hash}` });
  const wrongHash = await post({ envelope, action_hash: 'f'.repeat(64) });
  const forged = await post({ envelope: { ...envelope, signature: { ...envelope.signature, value: Buffer.alloc(64, 1).toString('base64url') } } });
  const otherSender = await post({ envelope: signedChallengeEnvelope(keys, { sender: { endpoint_id: 'ep_claude', owner_id: 'usr_chris' } }) });
  const expired = await post({ envelope: signedChallengeEnvelope(keys, { expires_at: new Date(Date.now() - 1000).toISOString() }) });
  const notObject = await post({ envelope: 'text' });
  await new Promise((resolve) => server.close(resolve));

  assert.equal(created.status, 201, JSON.stringify(created.body));
  const stored = challenges.get(created.body.challenge_id);
  assert.equal(stored.actionHash, hash);
  assert.equal(stored.conversationId, 'conv_gated');
  assert.equal(stored.messageId, 'msg_gated_1');
  assert.deepEqual(stored.capabilities, ['sigil.approval/request']);
  assert.deepEqual(stored.envelope, envelope);
  assert.equal(createdWithHash.status, 201);
  assert.equal(challenges.get(createdWithHash.body.challenge_id).actionHash, hash, 'a sha256:-prefixed hash is normalized to hex');
  assert.deepEqual([wrongHash.status, wrongHash.body.code], [400, 'INVALID_ACTION']);
  assert.deepEqual([forged.status, forged.body.code], [400, 'INVALID_SIGNATURE']);
  assert.deepEqual([otherSender.status, otherSender.body.code], [403, 'ROUTE_NOT_AUTHORIZED']);
  assert.deepEqual([expired.status, expired.body.code], [400, 'MESSAGE_EXPIRED']);
  assert.deepEqual([notObject.status, notObject.body.code], [400, 'INVALID_ACTION']);
  assert.equal(challenges.size, 2, 'rejected requests create no challenge');
});

async function healthWith(repository) {
  const server = createRelayServer({ registry: new Map(), repository, logger: { error: () => {}, warn: () => {}, info: () => {}, log: () => {} } });
  await new Promise((resolve) => server.listen(0, resolve));
  const result = await request(server.address().port, { method: 'GET', path: '/v1/health' });
  await new Promise((resolve) => server.close(resolve));
  return result;
}

test('GET /v1/health reports whether the database answers', async () => {
  const up = await healthWith({ async query() { return { rows: [] }; } });
  assert.equal(up.status, 200);
  assert.equal(up.body.db, 'ok');
  const down = await healthWith({ async query() { throw new Error('connection refused'); } });
  assert.equal(down.status, 503);
  assert.deepEqual(down.body, { status: 'degraded', db: 'unavailable' });
});

test('an authentication check that throws answers 503, not 401', async () => {
  const server = createRelayServer({ registry: new Map(), authenticate: async () => { throw new Error('db down'); }, logger: { error: () => {}, warn: () => {}, info: () => {}, log: () => {} } });
  await new Promise((resolve) => server.listen(0, resolve));
  const result = await request(server.address().port, { method: 'GET', path: '/v1/inbox' });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 503);
  assert.equal(result.body.code, 'SERVICE_UNAVAILABLE');
});
