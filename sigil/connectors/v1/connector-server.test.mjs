import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createConnectorServer } from './connector-server.mjs';
import crypto from 'node:crypto';
import { canonicalManifest } from './plugin-manifest.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function request(port, token, { method, path, body, headers = {}, metadata = true } = {}) {
  const contractHeaders = metadata ? { 'x-sigil-request-id': 'request-1234', 'x-sigil-contract': 'sigil.connector/v1', 'x-sigil-caller': 'test-host', 'x-sigil-capability-scope': 'sigil.task/*' } : {};
  const authorizationHeader = token === null ? {} : { authorization: `Bearer ${token}` };
  return new Promise((resolve, reject) => { const req = http.request({ port, method, path, headers: { ...authorizationHeader, 'content-type': 'application/json', ...contractHeaders, ...headers } }, (res) => { let text = ''; res.on('data', (chunk) => text += chunk); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text) })); }); req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined); });
}

test('connector server authenticates and exposes connector RPCs', async () => {
  const calls = []; const connector = { async sendTask(input) { calls.push(input); return { accepted: true }; }, async checkInbox() { return { items: [] }; }, async getResult(id) { return { id }; }, async requestApproval() { return { approved: false }; }, async resolveContext() { return { found: true }; }, async processDelivery(input) { return { state: 'processed', input }; }, async submitResult(input) { return { accepted: true, input }; } };
  const token = 'local-secret'; const app = createConnectorServer({ connector, token }); await app.listen(); const port = app.address().port;
  const denied = await request(port, 'wrong', { method: 'POST', path: '/v1/tasks', body: {} });
  const missing = await request(port, null, { method: 'POST', path: '/v1/tasks', body: {} });
  const sent = await request(port, token, { method: 'POST', path: '/v1/tasks', body: { envelope: { message_id: 'm1' } } });
  const result = await request(port, token, { method: 'GET', path: '/v1/results?task_id=t1' }); await app.close();
  assert.equal(denied.status, 401); assert.deepEqual(denied.body, { code: 'UNAUTHENTICATED', message: 'Authentication required' });
  assert.equal(missing.status, 401); assert.deepEqual(missing.body, { code: 'UNAUTHENTICATED', message: 'Authentication required' });
  assert.equal(sent.status, 200); assert.deepEqual(calls, [{ envelope: { message_id: 'm1' } }]); assert.deepEqual(result.body.result, { id: 't1' });
  assert.equal(app.address(), null);
});

test('connector server dispatches Claude process and result operations', async () => {
  const connector = { async processDelivery(input) { return { state: 'processed', input }; }, async submitResult(input) { return { accepted: true, input }; } };
  const app = createConnectorServer({ connector, token: 'local-secret' }); await app.listen(); const port = app.address().port;
  const processed = await request(port, 'local-secret', { method: 'POST', path: '/v1/process', body: { deliveryId: 'd1', task: { message_id: 'm1' } } });
  const submitted = await request(port, 'local-secret', { method: 'POST', path: '/v1/results', body: { task_id: 't1', status: 'processed' } }); await app.close();
  assert.deepEqual(processed.body.result, { state: 'processed', input: { deliveryId: 'd1', task: { message_id: 'm1' } } });
  assert.deepEqual(submitted.body.result, { accepted: true, input: { task_id: 't1', status: 'processed' } });
});

test('connector server returns structured malformed JSON errors', async () => {
  const app = createConnectorServer({ connector: { async sendTask() {} }, token: 'local-secret' }); await app.listen(); const port = app.address().port;
  const result = await new Promise((resolve, reject) => { const req = http.request({ port, method: 'POST', path: '/v1/tasks', headers: { authorization: 'Bearer local-secret', 'content-type': 'application/json' } }, (res) => { let text = ''; res.on('data', (chunk) => text += chunk); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) })); }); req.on('error', reject); req.end('{bad'); }); await app.close();
  assert.equal(result.status, 400); assert.equal(result.body.code, 'INVALID_ENVELOPE');
});

test('connector server rejects oversized RPC bodies', async () => {
  const connector = { async sendTask() { throw new Error('must not dispatch'); } };
  const app = createConnectorServer({ connector, token: 'local-secret' }); await app.listen(); const port = app.address().port;
  const result = await request(port, 'local-secret', { method: 'POST', path: '/v1/tasks', body: { data: 'x'.repeat(1024 * 1024 + 1) } }); await app.close();
  assert.equal(result.status, 413); assert.equal(result.body.code, 'REQUEST_TOO_LARGE');
});

test('connector server replays idempotent result and rejects conflicting reuse', async () => {
  let calls = 0;
  const app = createConnectorServer({ connector: { async sendTask(input) { calls += 1; return { accepted: input.value }; } }, token: 'local-secret' }); await app.listen(); const port = app.address().port;
  const first = await request(port, 'local-secret', { method: 'POST', path: '/v1/tasks', body: { value: 'a' }, headers: { 'x-sigil-idempotency-key': 'k1' } });
  const replay = await request(port, 'local-secret', { method: 'POST', path: '/v1/tasks', body: { value: 'a' }, headers: { 'x-sigil-idempotency-key': 'k1' } });
  const second = await request(port, 'local-secret', { method: 'POST', path: '/v1/tasks', body: { value: 'b' }, headers: { 'x-sigil-idempotency-key': 'k1' } }); await app.close();
  assert.equal(first.status, 200); assert.equal(replay.status, 200); assert.equal(second.status, 409); assert.equal(calls, 1);
});

test('connector server rejects missing or downgraded contract metadata', async () => {
  const app = createConnectorServer({ connector: { async sendTask() { throw new Error('must not dispatch'); } }, token: 'local-secret' }); await app.listen(); const port = app.address().port;
  const missing = await request(port, 'local-secret', { method: 'POST', path: '/v1/tasks', body: {}, metadata: false });
  const downgraded = await request(port, 'local-secret', { method: 'POST', path: '/v1/tasks', body: {}, headers: { 'x-sigil-contract': 'sigil.connector/v0' } }); await app.close();
  assert.equal(missing.status, 400); assert.equal(missing.body.code, 'INVALID_REQUEST_ID');
  assert.equal(downgraded.status, 426); assert.equal(downgraded.body.code, 'VERSION_UNSUPPORTED');
});

test('connector server applies rate and in-flight capacity limits', async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const app = createConnectorServer({ connector: { async sendTask() { await blocked; return { accepted: true }; } }, token: 'local-secret', maxInFlight: 1, maxRequestsPerWindow: 1, rateWindowMs: 60_000 }); await app.listen(); const port = app.address().port;
  const first = request(port, 'local-secret', { method: 'POST', path: '/v1/tasks', body: {}, headers: { 'x-sigil-request-id': 'request-first' } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const capacity = await request(port, 'local-secret', { method: 'POST', path: '/v1/tasks', body: {}, headers: { 'x-sigil-request-id': 'request-second' } });
  release(); await first; const limited = await request(port, 'local-secret', { method: 'POST', path: '/v1/tasks', body: {}, headers: { 'x-sigil-request-id': 'request-third' } }); await app.close();
  assert.equal(capacity.status, 503); assert.equal(capacity.body.code, 'BACKPRESSURE'); assert.equal(limited.status, 429); assert.equal(limited.body.code, 'RATE_LIMITED');
});

test('connector rate limits are isolated per caller', async () => {
  let calls = 0;
  const app = createConnectorServer({ connector: { async sendTask() { calls += 1; return { accepted: true }; } }, token: 'local-secret', resolveCaller: (request) => request.headers['x-sigil-caller'], maxRequestsPerWindow: 1, rateWindowMs: 60_000 }); await app.listen(); const port = app.address().port;
  const first = await request(port, 'local-secret', { method: 'POST', path: '/v1/tasks', body: {}, headers: { 'x-sigil-caller': 'codex-host' } });
  const throttled = await request(port, 'local-secret', { method: 'POST', path: '/v1/tasks', body: {}, headers: { 'x-sigil-caller': 'codex-host' } });
  const isolated = await request(port, 'local-secret', { method: 'POST', path: '/v1/tasks', body: {}, headers: { 'x-sigil-caller': 'claude-host' } }); await app.close();
  assert.equal(first.status, 200); assert.equal(throttled.status, 429); assert.equal(isolated.status, 200); assert.equal(calls, 2);
});

test('connector server enforces verified package identity and caller allow-list', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const manifest = { package_id: 'sigil.codex.connector', contract: 'sigil.connector/v1', host: 'codex', permissions: ['sigil.task/*'], executable_digest: 'a'.repeat(64), publisher_key_id: 'publisher-1' };
  manifest.signature = crypto.sign(null, Buffer.from(canonicalManifest(manifest)), privateKey).toString('base64url');
  const app = createConnectorServer({ connector: { async sendTask() { return { accepted: true }; } }, token: 'local-secret', manifest, publisherKeys: new Map([['publisher-1', publicKey]]), allowedCallers: ['codex-host'] }); await app.listen(); const port = app.address().port;
  const deniedCaller = await request(port, 'local-secret', { method: 'POST', path: '/v1/tasks', body: {}, headers: { 'x-sigil-caller': 'other-host', 'x-sigil-package-id': manifest.package_id } });
  const deniedPackage = await request(port, 'local-secret', { method: 'POST', path: '/v1/tasks', body: {}, headers: { 'x-sigil-caller': 'codex-host', 'x-sigil-package-id': 'sigil.claude.connector' } });
  const allowed = await request(port, 'local-secret', { method: 'POST', path: '/v1/tasks', body: {}, headers: { 'x-sigil-caller': 'codex-host', 'x-sigil-package-id': manifest.package_id } }); await app.close();
  assert.equal(deniedCaller.status, 403); assert.equal(deniedCaller.body.code, 'CALLER_NOT_ALLOWED'); assert.equal(deniedPackage.status, 403); assert.equal(deniedPackage.body.code, 'PACKAGE_ID_MISMATCH'); assert.equal(allowed.status, 200);
});

test('connector HTTP context route enforces grant, path, and integrity boundaries', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sigil-http-context-')); await fs.mkdir(path.join(root, 'src')); await fs.writeFile(path.join(root, 'src/a.txt'), 'safe');
  const integrity = `sha256:${crypto.createHash('sha256').update('safe').digest('hex')}`;
  const app = createConnectorServer({ connector: {}, token: 'local-secret', resolveCaller: () => 'ep_claude', contextRoot: root, contextGrants: [{ subject: 'ep_claude', capability: 'sigil.core/read_shared_context', scope: 'scope:project/p1', expires_at: '2030-01-01T00:00:00Z' }] }); await app.listen(); const port = app.address().port;
  const base = { ref_id: 'ctx_1', kind: 'file_bundle', access: 'explicit_grant', subject: 'ep_claude', scope: 'scope:project/p1/context/r1', paths: ['src/a.txt'], integrity };
  const allowed = await request(port, 'local-secret', { method: 'POST', path: '/v1/context', body: base, headers: { 'x-sigil-capability-scope': 'sigil.core/read_shared_context' } });
  const denied = await request(port, 'local-secret', { method: 'POST', path: '/v1/context', body: { ...base, paths: ['../secret'] }, headers: { 'x-sigil-capability-scope': 'sigil.core/read_shared_context' } }); await app.close();
  assert.equal(allowed.status, 200); assert.equal(denied.status, 400); assert.equal(denied.body.code, 'CONTEXT_PATH_DENIED');
});

test('connector server exposes /mcp/memory for unified knowledge base access', async () => {
  const app = createConnectorServer({ connector: {}, token: 'local-secret' });
  await app.listen();
  const port = app.address().port;

  const res = await request(port, 'local-secret', {
    method: 'POST',
    path: '/mcp/memory',
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' }
    }
  });
  await app.close();

  assert.equal(res.status, 200);
  assert.equal(res.body.id, 1);
  assert.equal(res.body.result.serverInfo.name, 'kb-context-cache');
  assert.equal(res.headers['access-control-allow-origin'], undefined);
});

function countingKb() {
  const calls = [];
  const kbModule = {
    daemonDatabase() { calls.push('daemonDatabase'); return {}; },
    processRpcMessage(_db, message) {
      calls.push(message?.method ?? 'message');
      const result = message?.method === 'initialize'
        ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'stub-kb' } }
        : { content: [{ type: 'text', text: 'ok' }] };
      return { jsonrpc: '2.0', id: message?.id ?? null, result };
    }
  };
  return { calls, kbModule };
}

function rawMemory(port, { method, path = '/mcp/memory', token, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    if (token) reqHeaders.authorization = `Bearer ${token}`;
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
        resolve({ status: res.statusCode, headers: res.headers, text, body: parsed });
      });
    });
    req.on('error', reject);
    req.setTimeout(2000, () => { req.destroy(); reject(new Error('memory response timed out')); });
    req.end(body);
  });
}

function openMemorySse(port, { token, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { accept: 'text/event-stream', ...headers };
    if (token) reqHeaders.authorization = `Bearer ${token}`;
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/mcp/memory', headers: reqHeaders }, (res) => {
      const chunks = [];
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
          close() { req.destroy(); res.destroy(); }
        });
      };
      res.on('data', (chunk) => { chunks.push(chunk); if (res.statusCode === 200) finish(); });
      res.on('end', finish);
      res.on('error', (error) => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } });
    });
    const timer = setTimeout(() => { req.destroy(); reject(new Error('memory SSE timed out')); }, 2000);
    req.on('error', (error) => { clearTimeout(timer); reject(error); });
    req.end();
  });
}

function assertAcaoNotStar(headers) {
  assert.notEqual(headers['access-control-allow-origin'], '*');
}

const memoryInit = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
const memoryCall = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'query_context_cache', arguments: { query: 'memory' } } });

async function withMemoryServer(extra, fn) {
  const kb = countingKb();
  const app = createConnectorServer({ connector: { async sendTask() { return { accepted: true }; } }, token: 'local-secret', kbModule: kb.kbModule, ...extra });
  await app.listen();
  try { await fn(app.address().port, kb); }
  finally { await app.close(); }
}

test('mcp memory rejects a missing or wrong bearer before the kb module', async () => {
  await withMemoryServer({}, async (port, kb) => {
    const missing = await rawMemory(port, { method: 'POST', body: memoryInit, headers: { 'content-type': 'application/json' } });
    const wrong = await rawMemory(port, { method: 'POST', token: 'wrong-token', body: memoryInit, headers: { 'content-type': 'application/json' } });
    const badOrigin = await rawMemory(port, { method: 'POST', body: memoryInit, headers: { 'content-type': 'application/json', origin: 'https://evil.example' } });
    assert.equal(missing.status, 401);
    assert.deepEqual(missing.body, { code: 'UNAUTHENTICATED', message: 'Authentication required' });
    assert.equal(wrong.status, 401);
    assert.deepEqual(wrong.body, { code: 'UNAUTHENTICATED', message: 'Authentication required' });
    assert.equal(badOrigin.status, 401);
    assert.equal(badOrigin.body.code, 'UNAUTHENTICATED');
    assertAcaoNotStar(missing.headers);
    assertAcaoNotStar(wrong.headers);
    assertAcaoNotStar(badOrigin.headers);
    assert.equal(kb.calls.length, 0);
  });
});

test('mcp memory accepts a valid bearer and reaches the stub kb', async () => {
  await withMemoryServer({}, async (port, kb) => {
    const init = await rawMemory(port, { method: 'POST', token: 'local-secret', body: memoryInit, headers: { 'content-type': 'application/json' } });
    const call = await rawMemory(port, { method: 'POST', token: 'local-secret', body: memoryCall, headers: { 'content-type': 'application/json' } });
    assert.equal(init.status, 200);
    assert.equal(init.body.result.serverInfo.name, 'stub-kb');
    assert.equal(call.status, 200);
    assert.deepEqual(call.body.result.content, [{ type: 'text', text: 'ok' }]);
    assert.deepEqual(kb.calls, ['daemonDatabase', 'initialize', 'daemonDatabase', 'tools/call']);
    assert.deepEqual(Object.keys(init.headers).filter((name) => name.startsWith('access-control-')), []);
    assert.deepEqual(Object.keys(call.headers).filter((name) => name.startsWith('access-control-')), []);
    assertAcaoNotStar(init.headers);
    assertAcaoNotStar(call.headers);
  });
});

test('mcp memory SSE requires the same bearer', async () => {
  await withMemoryServer({}, async (port, kb) => {
    const denied = await openMemorySse(port);
    try {
      assert.equal(denied.status, 401);
      assert.equal(JSON.parse(denied.text).code, 'UNAUTHENTICATED');
      assert.equal(kb.calls.length, 0);
      assertAcaoNotStar(denied.headers);
    } finally { denied.close(); }
    const sse = await openMemorySse(port, { token: 'local-secret' });
    try {
      assert.equal(sse.status, 200);
      assert.equal(sse.headers['content-type'], 'text/event-stream');
      assert.match(sse.text, /event:\s*endpoint/);
      assert.match(sse.text, /\/mcp\/memory\/message\?sessionId=/);
      assert.equal(sse.headers['access-control-allow-origin'], undefined);
      assertAcaoNotStar(sse.headers);
      assert.ok(kb.calls.includes('daemonDatabase'));
    } finally { sse.close(); }
  });
});

test('mcp memory CORS echoes only an allowlisted origin', async () => {
  const origin = 'https://memory.example';
  await withMemoryServer({ allowedOrigins: [origin, '*'] }, async (port, kb) => {
    const preflight = await rawMemory(port, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST' } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.text, '');
    assert.equal(preflight.headers['access-control-allow-origin'], origin);
    assert.equal(preflight.headers.vary, 'Origin');
    assert.equal(preflight.headers['access-control-allow-methods'], 'GET, POST, OPTIONS');
    assert.equal(preflight.headers['access-control-allow-headers'], 'Content-Type, Authorization, Mcp-Session-Id');
    assert.equal(kb.calls.length, 0);

    const posted = await rawMemory(port, { method: 'POST', token: 'local-secret', body: memoryInit, headers: { 'content-type': 'application/json', origin } });
    assert.equal(posted.status, 200);
    assert.equal(posted.headers['access-control-allow-origin'], origin);
    assert.equal(posted.headers.vary, 'Origin');
    assertAcaoNotStar(posted.headers);
    assert.ok(kb.calls.includes('initialize'));

    const beforeBlock = kb.calls.length;
    const blockedPreflight = await rawMemory(port, { method: 'OPTIONS', headers: { origin: 'https://evil.example' } });
    const blockedPost = await rawMemory(port, { method: 'POST', token: 'local-secret', body: memoryCall, headers: { 'content-type': 'application/json', origin: 'https://evil.example' } });
    const missingOriginPreflight = await rawMemory(port, { method: 'OPTIONS' });
    assert.equal(blockedPreflight.status, 403);
    assert.equal(blockedPreflight.body.code, 'ORIGIN_NOT_ALLOWED');
    assert.equal(blockedPost.status, 403);
    assert.equal(blockedPost.body.code, 'ORIGIN_NOT_ALLOWED');
    assert.equal(missingOriginPreflight.status, 403);
    assert.equal(missingOriginPreflight.body.code, 'ORIGIN_NOT_ALLOWED');
    assert.equal(blockedPreflight.headers['access-control-allow-origin'], undefined);
    assert.equal(blockedPost.headers['access-control-allow-origin'], undefined);
    assertAcaoNotStar(blockedPreflight.headers);
    assertAcaoNotStar(blockedPost.headers);
    assert.equal(kb.calls.length, beforeBlock);
  });
});

test('mcp memory auth does not change /v1 auth or rate limits', async () => {
  const kb = countingKb();
  let calls = 0;
  const app = createConnectorServer({
    connector: { async sendTask() { calls += 1; return { accepted: true }; } },
    token: 'local-secret',
    kbModule: kb.kbModule,
    maxRequestsPerWindow: 1,
    rateWindowMs: 60_000
  });
  await app.listen();
  const port = app.address().port;
  try {
    const memory = await rawMemory(port, { method: 'POST', token: 'local-secret', body: memoryInit, headers: { 'content-type': 'application/json' } });
    const missing = await request(port, null, { method: 'POST', path: '/v1/tasks', body: {} });
    const first = await request(port, 'local-secret', { method: 'POST', path: '/v1/tasks', body: {} });
    const second = await request(port, 'local-secret', { method: 'POST', path: '/v1/tasks', body: {}, headers: { 'x-sigil-request-id': 'request-second' } });
    assert.equal(memory.status, 200);
    assert.equal(missing.status, 401);
    assert.equal(missing.body.code, 'UNAUTHENTICATED');
    assert.equal(first.status, 200);
    assert.equal(first.body.result.accepted, true);
    assert.equal(second.status, 429);
    assert.equal(second.body.code, 'RATE_LIMITED');
    assert.equal(calls, 1);
    assertAcaoNotStar(memory.headers);
    assertAcaoNotStar(first.headers);
    assertAcaoNotStar(missing.headers);
  } finally {
    await app.close();
  }
});
