import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createIdentity } from './identity.mjs';
import { addEndpointToRegistry } from './registry-store.mjs';
import { freeDistinctPorts } from '../scripts/test-free-ports.mjs';

const sigilCli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'sigil.mjs');

const EXIT_LIMIT_MS = 5_000;

// The registry that `sigil init` writes, without starting the CLI for it.
function fixtureCwd() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-relay-bind-test-'));
  const name = `test_${crypto.randomUUID().replaceAll('-', '')}`;
  addEndpointToRegistry(path.join(cwd, '.sigil', 'registry.json'), createIdentity({ ownerId: `usr_${name}@local`, endpointId: `ep_${name}@local` }));
  return cwd;
}

// Port 0 lets the OS choose, so nothing can take the port first.
async function occupy(port = 0) {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.listen(port, '127.0.0.1', resolve).once('error', reject));
  return { port: server.address().port, server };
}

// The process must exit by itself within EXIT_LIMIT_MS of reporting the bind
// failure. The clock starts at that report, not at spawn: on a busy machine
// Node start-up alone takes longer than the limit. A relay that never reports
// one runs into the test timeout.
async function assertRelayUpFailsClosed(t, args, listener, env = process.env) {
  const child = spawn(process.execPath, [sigilCli, 'relay', 'up', ...args], { cwd: fixtureCwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  const exited = new Promise((resolve) => child.once('close', resolve));
  let output = '';
  const reported = new Promise((resolve) => {
    const collect = (chunk) => { output += chunk; if (/listener failed to bind/.test(output)) resolve(); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
  });
  await Promise.race([reported, exited]);
  let timer;
  const hung = new Promise((resolve) => { timer = setTimeout(resolve, EXIT_LIMIT_MS, 'hung'); });
  const status = await Promise.race([exited, hung]);
  clearTimeout(timer);
  assert.notEqual(status, 'hung', `${listener} bind hung: ${output}`);
  assert.notEqual(status, 0, output);
  assert.match(output, new RegExp(`${listener} listener failed to bind`));
  assert.match(output, /EADDRINUSE|address already in use/i);
}

test('relay up fails closed when relay listener cannot bind', { timeout: 30_000 }, async (t) => {
  const occupied = await occupy();
  try {
    await assertRelayUpFailsClosed(t, ['--port', String(occupied.port), '--stream-port', '0'], 'relay');
  } finally {
    await new Promise((resolve) => occupied.server.close(resolve));
  }
});

test('relay up fails closed when reply ingress listener cannot bind', { skip: !process.env.SIGIL_TEST_DATABASE_URL, timeout: 60_000 }, async (t) => {
  const [port, streamPort, publicPort, ingressPort] = await freeDistinctPorts(4);
  const occupied = await occupy(ingressPort);
  try {
    const env = { ...process.env, SIGIL_TEST_BOT_WRAP: Buffer.alloc(32, 7).toString('base64') };
    await assertRelayUpFailsClosed(t, ['--port', String(port), '--stream-port', String(streamPort), '--public-port', String(publicPort), '--database-url', process.env.SIGIL_TEST_DATABASE_URL, '--room-bot-key-wrap-key', 'SIGIL_TEST_BOT_WRAP', '--ingress-origin', 'https://relay.example', '--ingress-port', String(ingressPort)], 'reply ingress', env);
  } finally {
    await new Promise((resolve) => occupied.server.close(resolve));
  }
});
