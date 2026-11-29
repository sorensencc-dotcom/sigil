// Contract test: the real connector-daemon serves /mcp/memory on loopback with a
// disposable identity and cache. Guards the kb-sync sandbox contract (port 4412).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createIdentity } from './identity.mjs';

const daemon = path.resolve(import.meta.dirname, 'connector-daemon.mjs');
const fixture = path.resolve(import.meta.dirname, 'fixtures', 'kb-memory-server.fixture.mjs');

function listenOnce(port) {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(port, '127.0.0.1', () => resolve(s));
  });
}

// 4412 when free, otherwise any free loopback port.
async function pickPort() {
  const s = await listenOnce(4412).catch(() => listenOnce(0));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

async function rpc(url, token, id, method, params = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  assert.equal(res.status, 200);
  return res.json();
}

async function waitForPort(port, child, logs) {
  for (let i = 0; i < 100; i += 1) {
    if (child.exitCode !== null) throw new Error(`daemon exited early: ${logs()}`);
    const up = await new Promise((resolve) => {
      const c = net.connect(port, '127.0.0.1', () => { c.destroy(); resolve(true); });
      c.once('error', () => resolve(false));
    });
    if (up) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`daemon never listened: ${logs()}`);
}

test('connector-daemon serves query_context_cache from a disposable cache (no fallback)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-kb-contract-'));
  let child;
  try {
    const identityPath = path.join(dir, 'fake.identity.json');
    const identity = createIdentity({ ownerId: 'owner_fixture', endpointId: 'ep_fixture', kind: 'agent' });
    fs.writeFileSync(identityPath, JSON.stringify(identity));
    const cachePath = path.join(dir, 'cache.json');
    fs.writeFileSync(cachePath, JSON.stringify({ notes: [{ topic: 'sandbox', text: 'contract-marker-4412 lives here' }] }));

    const port = await pickPort();
    let output = '';
    // No --relay-url: also proves memory-only mode needs no relay.
    child = spawn(process.execPath, [daemon, '--port', String(port), '--identity', identityPath], {
      env: { ...process.env, KB_MEMORY_SERVER_PATH: fixture, KB_FIXTURE_CACHE: cachePath, SIGIL_CONNECTOR_ALLOWED_ORIGINS: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    await waitForPort(port, child, () => output);

    const url = `http://127.0.0.1:${port}/mcp/memory`;
    const init = await rpc(url, identity.connector_token, 1, 'initialize', { protocolVersion: '2024-11-05' });
    assert.ok(init.result?.serverInfo, JSON.stringify(init));

    const list = await rpc(url, identity.connector_token, 2, 'tools/list');
    assert.ok(list.result.tools.some((t) => t.name === 'query_context_cache'));

    const call = await rpc(url, identity.connector_token, 3, 'tools/call', { name: 'query_context_cache', arguments: { query: 'contract-marker' } });
    assert.equal(call.error, undefined, JSON.stringify(call.error));
    const text = call.result.content[0].text;
    assert.ok(!text.startsWith('[fallback-cache]'), text);
    assert.match(text, /contract-marker-4412/);
  } finally {
    if (child && child.exitCode === null) {
      child.kill();
      await new Promise((r) => child.once('exit', r));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function spawnDaemon(args, env = {}) {
  let stderr = '';
  const child = spawn(process.execPath, [daemon, ...args], {
    env: { ...process.env, SIGIL_CONNECTOR_ALLOWED_ORIGINS: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdout.on('data', () => {});
  return { child, logs: () => stderr };
}

function exitCode(child) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      setTimeout(() => resolve(code), 30);
    };
    const timer = setTimeout(() => finish('timeout'), 3000);
    child.once('exit', (code) => { clearTimeout(timer); finish(code); });
    if (child.exitCode !== null) { clearTimeout(timer); finish(child.exitCode); }
  });
}

test('connector-daemon refuses to start when the identity has no connector token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-kb-notoken-'));
  const identity = createIdentity({ ownerId: 'owner_fixture', endpointId: 'ep_fixture', kind: 'agent' });
  delete identity.connector_token;
  const identityPath = path.join(dir, 'fake.identity.json');
  fs.writeFileSync(identityPath, JSON.stringify(identity));
  const { child, logs } = spawnDaemon(['--port', '0', '--identity', identityPath]);
  try {
    assert.equal(await exitCode(child), 1);
    assert.match(logs(), /connector_token/);
    assert.doesNotMatch(logs(), /token_local_dev/);
  } finally {
    if (child.exitCode === null) child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('connector-daemon rejects an allowed origin that is not an http origin', async () => {
  const cases = [
    ['--allowed-origin', '*'],
    ['--allowed-origin', 'https://memory.example/mcp'],
  ];
  for (const args of cases) {
    const { child, logs } = spawnDaemon(['--port', '0', '--identity', 'unused', ...args]);
    try {
      assert.equal(await exitCode(child), 1);
      assert.match(logs(), /Invalid allowed origin/);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  }
  const { child, logs } = spawnDaemon(['--port', '0', '--identity', 'unused'], { SIGIL_CONNECTOR_ALLOWED_ORIGINS: 'ftp://memory.example' });
  try {
    assert.equal(await exitCode(child), 1);
    assert.match(logs(), /Invalid allowed origin/);
  } finally {
    if (child.exitCode === null) child.kill();
  }
});

test('connector-daemon accepts an explicit --token when the identity has no connector token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-kb-flagtoken-'));
  let child;
  try {
    const identity = createIdentity({ ownerId: 'owner_fixture', endpointId: 'ep_fixture', kind: 'agent' });
    delete identity.connector_token;
    const identityPath = path.join(dir, 'fake.identity.json');
    fs.writeFileSync(identityPath, JSON.stringify(identity));
    const cachePath = path.join(dir, 'cache.json');
    fs.writeFileSync(cachePath, JSON.stringify({ notes: [] }));
    const port = await pickPort();
    const token = 'connector-test-token';
    let output = '';
    child = spawn(process.execPath, [daemon, '--port', String(port), '--identity', identityPath, '--token', token, '--allowed-origin', 'https://memory.example'], {
      env: { ...process.env, KB_MEMORY_SERVER_PATH: fixture, KB_FIXTURE_CACHE: cachePath, SIGIL_CONNECTOR_ALLOWED_ORIGINS: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    await waitForPort(port, child, () => output);
    const init = await rpc(`http://127.0.0.1:${port}/mcp/memory`, token, 1, 'initialize', { protocolVersion: '2024-11-05' });
    assert.ok(init.result?.serverInfo);
    assert.doesNotMatch(output, /connector-test-token/);
  } finally {
    if (child && child.exitCode === null) {
      child.kill();
      await new Promise((r) => child.once('exit', r));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
