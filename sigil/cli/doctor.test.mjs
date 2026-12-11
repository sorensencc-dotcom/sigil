import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createIdentity } from './identity.mjs';
import { checkKeypair, checkPinnedPeersConnectivity, checkRelayConnectivity, findPackageRoot } from './doctor.mjs';

test('checkKeypair reports ok: true and the key_id for a valid identity, without leaking key material', () => {
  const identity = createIdentity({ ownerId: 'usr_test', endpointId: 'ep_test' });
  const result = checkKeypair(identity);
  assert.deepEqual(result, { ok: true, keyId: identity.key_id });
});

test('checkKeypair reports ok: false when key_id is missing', () => {
  const identity = createIdentity({ ownerId: 'usr_test', endpointId: 'ep_test' });
  delete identity.key_id;
  const result = checkKeypair(identity);
  assert.equal(result.ok, false);
  assert.match(result.error, /key_id/);
});

test('checkKeypair reports ok: false when the private key is corrupted', () => {
  const identity = createIdentity({ ownerId: 'usr_test', endpointId: 'ep_test' });
  identity.private_key_pem = identity.private_key_pem.replace('A', 'B');
  const result = checkKeypair(identity);
  assert.equal(result.ok, false);
  assert.equal(result.keyId, identity.key_id);
});

test('checkKeypair reports ok: false when the public key does not match the private key', () => {
  const other = createIdentity({ ownerId: 'usr_other', endpointId: 'ep_other' });
  const identity = createIdentity({ ownerId: 'usr_test', endpointId: 'ep_test' });
  identity.public_key_pem = other.public_key_pem;
  const result = checkKeypair(identity);
  assert.equal(result.ok, false);
  assert.equal(result.keyId, identity.key_id);
});

test('checkRelayConnectivity reports ok: true with a latency measurement when the relay health route responds', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  try {
    const result = await checkRelayConnectivity(`http://127.0.0.1:${port}`);
    assert.equal(result.ok, true);
    assert.equal(typeof result.latencyMs, 'number');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('checkRelayConnectivity reports ok: false with the HTTP status when the relay responds with an error', async () => {
  const server = http.createServer((req, res) => { res.writeHead(503); res.end(); });
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  try {
    const result = await checkRelayConnectivity(`http://127.0.0.1:${port}`);
    assert.equal(result.ok, false);
    assert.match(result.error, /503/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('checkRelayConnectivity reports ok: false on timeout instead of hanging, and does not leave the timer open', async () => {
  const result = await checkRelayConnectivity('http://127.0.0.1:1', {
    timeoutMs: 20,
    fetchImpl: () => new Promise(() => {}),
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /20ms/);
});

test('checkRelayConnectivity reports ok: false with the underlying error message on a network failure', async () => {
  const result = await checkRelayConnectivity('http://127.0.0.1:1', {
    fetchImpl: () => Promise.reject(new Error('ECONNREFUSED')),
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /ECONNREFUSED/);
});

test('findPackageRoot resolves to the audit package root, not process.cwd()', () => {
  const originalCwd = process.cwd();
  process.chdir(os.tmpdir());
  try {
    const root = findPackageRoot();
    assert.ok(fs.existsSync(path.join(root, 'package.json')));
    assert.ok(
      fs.existsSync(path.join(root, 'jcs-audit-lib.mjs')) ||
      fs.existsSync(path.join(root, 'sigil', 'relay', 'v1')),
      'expected the package root that owns the audit tree',
    );
    assert.notEqual(root, process.cwd());
  } finally {
    process.chdir(originalCwd);
  }
});

test('findPackageRoot skips a nested CLI package.json in favor of the real sigil package root', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-doctor-root-'));
  try {
    const realRoot = path.join(tmp, 'pkg');
    const cliDir = path.join(realRoot, 'sigil', 'cli');
    fs.mkdirSync(cliDir, { recursive: true });
    fs.mkdirSync(path.join(realRoot, 'sigil', 'relay', 'v1'), { recursive: true });
    fs.writeFileSync(path.join(realRoot, 'package.json'), JSON.stringify({ name: '@sorensencc/sigil', version: '0.0.0' }));
    fs.writeFileSync(path.join(realRoot, 'jcs-audit-lib.mjs'), '// stub\n');
    fs.writeFileSync(path.join(cliDir, 'package.json'), JSON.stringify({ name: '@sorensencc/sigil-cli', version: '0.0.0' }));

    const root = findPackageRoot(cliDir);
    assert.equal(root, realRoot);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('findPackageRoot falls back to the nearest package.json when no audit-root signals exist', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-doctor-fallback-'));
  try {
    const nested = path.join(tmp, 'only-cli');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, 'package.json'), JSON.stringify({ name: '@sorensencc/sigil-cli', version: '0.0.0' }));
    const deeper = path.join(nested, 'src');
    fs.mkdirSync(deeper);
    const root = findPackageRoot(deeper);
    assert.equal(root, nested);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('checkPinnedPeersConnectivity returns ok: true and empty results when peer list is empty', async () => {
  const result = await checkPinnedPeersConnectivity([], {
    fetchImpl: () => { throw new Error('should not fetch'); },
  });
  assert.deepEqual(result, { ok: true, results: [] });
});

test('checkPinnedPeersConnectivity checks all pinned peers concurrently and reports per-domain latency', async () => {
  const seenUrls = [];
  const result = await checkPinnedPeersConnectivity(
    [
      { domain: 'alpha.example.com', relayUrl: 'https://alpha.example.com/v1' },
      { domain: 'beta.example.com', relayUrl: 'https://beta.example.com:8443' },
    ],
    {
      fetchImpl: async (url) => {
        seenUrls.push(String(url));
        return { ok: true, status: 200 };
      },
    },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(seenUrls, [
    'https://alpha.example.com/v1/health',
    'https://beta.example.com:8443/v1/health',
  ]);
  assert.equal(result.results.length, 2);
  for (const entry of result.results) {
    assert.equal(entry.ok, true);
    assert.equal(typeof entry.latencyMs, 'number');
  }
  assert.equal(result.results[0].domain, 'alpha.example.com');
  assert.equal(result.results[1].domain, 'beta.example.com');
});

test('checkPinnedPeersConnectivity reports partial failure when one peer returns 200 and another returns 503 or times out', async () => {
  const result = await checkPinnedPeersConnectivity(
    [
      { domain: 'ok.example.com', relayUrl: 'https://ok.example.com' },
      { domain: 'err.example.com', relayUrl: 'https://err.example.com' },
      { domain: 'slow.example.com', relayUrl: 'https://slow.example.com' },
    ],
    {
      timeoutMs: 25,
      fetchImpl: async (url) => {
        const href = String(url);
        if (href.startsWith('https://ok.example.com')) return { ok: true, status: 200 };
        if (href.startsWith('https://err.example.com')) return { ok: false, status: 503 };
        return new Promise(() => {});
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.results.length, 3);
  assert.equal(result.results[0].domain, 'ok.example.com');
  assert.equal(result.results[0].ok, true);
  assert.equal(typeof result.results[0].latencyMs, 'number');

  assert.equal(result.results[1].domain, 'err.example.com');
  assert.equal(result.results[1].ok, false);
  assert.match(result.results[1].error, /503/);

  assert.equal(result.results[2].domain, 'slow.example.com');
  assert.equal(result.results[2].ok, false);
  assert.match(result.results[2].error, /25ms/);
});
