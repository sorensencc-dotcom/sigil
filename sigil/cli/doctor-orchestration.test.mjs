import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createIdentity } from './identity.mjs';
import { runDoctor } from './doctor.mjs';
import { printDoctorReport } from './sigil.mjs';

const execFileAsync = promisify(execFile);
const sigilPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'sigil.mjs');

const passingJcs = () => ({ pass: true, issues: [] });
const passingDep = () => ({ pass: true, issues: [] });
const failingJcs = () => ({ pass: false, issues: [{ code: 'X', file: 'f', severity: 'error', message: 'bad' }] });

test('runDoctor passes overall when both audits pass and no identity/relay were given', async () => {
  const result = await runDoctor({ auditFns: { runJcsAudit: passingJcs, runDepAudit: passingDep } });
  assert.equal(result.pass, true);
  assert.equal(result.checks.jcs.pass, true);
  assert.equal(result.checks.dep.pass, true);
  assert.equal(result.checks.keypair, undefined);
  assert.equal(result.checks.relay, undefined);
});

test('runDoctor fails overall when an audit fails', async () => {
  const result = await runDoctor({ auditFns: { runJcsAudit: failingJcs, runDepAudit: passingDep } });
  assert.equal(result.pass, false);
  assert.equal(result.checks.jcs.pass, false);
});

test('runDoctor runs the keypair check when identityPath is given, and folds a failure into overall pass', async () => {
  const identity = createIdentity({ ownerId: 'usr_test', endpointId: 'ep_test' });
  const result = await runDoctor({
    auditFns: { runJcsAudit: passingJcs, runDepAudit: passingDep },
    loadIdentityFn: () => identity,
    identityPath: '/fake/path.json',
  });
  assert.equal(result.pass, true);
  assert.equal(result.checks.keypair.ok, true);
  assert.equal(result.checks.keypair.keyId, identity.key_id);
});

test('runDoctor runs the relay check when relayUrl is given, injecting fetchImpl through', async () => {
  const result = await runDoctor({
    auditFns: { runJcsAudit: passingJcs, runDepAudit: passingDep },
    relayUrl: 'http://127.0.0.1:1',
    fetchImpl: async () => ({ ok: true, status: 200 }),
  });
  assert.equal(result.pass, true);
  assert.equal(result.checks.relay.ok, true);
});

test('runDoctor overall pass is false when the relay check fails, even if both audits pass', async () => {
  const result = await runDoctor({
    auditFns: { runJcsAudit: passingJcs, runDepAudit: passingDep },
    relayUrl: 'http://127.0.0.1:1',
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.equal(result.pass, false);
  assert.equal(result.checks.relay.ok, false);
});

test('runDoctor with checkPeers and empty peer list passes cleanly without touching network', async () => {
  const result = await runDoctor({
    auditFns: { runJcsAudit: passingJcs, runDepAudit: passingDep },
    checkPeers: true,
    listPeersFn: async () => [],
    fetchImpl: () => { throw new Error('should not fetch'); },
  });
  assert.equal(result.pass, true);
  assert.deepEqual(result.checks.peers, { ok: true, results: [] });
});

test('runDoctor with checkPeers passes when all pinned peers return 200 and reports per-domain latency', async () => {
  const result = await runDoctor({
    auditFns: { runJcsAudit: passingJcs, runDepAudit: passingDep },
    checkPeers: true,
    listPeersFn: async () => [
      { domain: 'alpha.example.com', relayUrl: 'https://alpha.example.com' },
      { domain: 'beta.example.com', relayUrl: 'https://beta.example.com' },
    ],
    fetchImpl: async () => ({ ok: true, status: 200 }),
  });
  assert.equal(result.pass, true);
  assert.equal(result.checks.peers.ok, true);
  assert.equal(result.checks.peers.results.length, 2);
  assert.equal(typeof result.checks.peers.results[0].latencyMs, 'number');
  assert.equal(typeof result.checks.peers.results[1].latencyMs, 'number');
});

test('runDoctor with checkPeers fails when one peer returns 200 and another returns 503', async () => {
  const result = await runDoctor({
    auditFns: { runJcsAudit: passingJcs, runDepAudit: passingDep },
    checkPeers: true,
    listPeersFn: async () => [
      { domain: 'ok.example.com', relayUrl: 'https://ok.example.com' },
      { domain: 'down.example.com', relayUrl: 'https://down.example.com' },
    ],
    fetchImpl: async (url) => (String(url).includes('ok.example.com') ? { ok: true, status: 200 } : { ok: false, status: 503 }),
  });
  assert.equal(result.pass, false);
  assert.equal(result.checks.peers.ok, false);
  assert.equal(result.checks.peers.results[0].ok, true);
  assert.equal(result.checks.peers.results[1].ok, false);
  assert.match(result.checks.peers.results[1].error, /503/);
});

test('printDoctorReport prints per-domain PASS/FAIL lines when checks.peers is present', () => {
  const lines = [];
  const origLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    printDoctorReport({
      pass: false,
      checks: {
        jcs: { pass: true, issues: [] },
        dep: { pass: true, issues: [] },
        peers: {
          ok: false,
          results: [
            { domain: 'ok.example.com', relayUrl: 'https://ok.example.com', ok: true, latencyMs: 12 },
            { domain: 'down.example.com', relayUrl: 'https://down.example.com', ok: false, error: 'relay responded with HTTP 503' },
          ],
        },
      },
    });
  } finally {
    console.log = origLog;
  }
  const output = lines.join('\n');
  assert.match(output, /Pinned peers: FAIL/);
  assert.match(output, /ok\.example\.com \(https:\/\/ok\.example\.com\): PASS \(12ms\)/);
  assert.match(output, /down\.example\.com \(https:\/\/down\.example\.com\): FAIL \(relay responded with HTTP 503\)/);
  assert.match(output, /sigil doctor: FAIL/);
});

test('sigil doctor --peers fails closed with a clear error when no database is configured', async () => {
  let exitCode = 0;
  let stderr = '';
  try {
    await execFileAsync(process.execPath, [sigilPath, 'doctor', '--peers'], {
      env: { ...process.env, SIGIL_DATABASE_URL: '' },
    });
  } catch (err) {
    exitCode = err.code;
    stderr = err.stderr ?? '';
  }
  assert.equal(exitCode, 1);
  assert.match(stderr, /sigil doctor --peers requires --database-url/);
});

test('sigil doctor --json without --peers succeeds and omits checks.peers when audits pass', async () => {
  const { stdout } = await execFileAsync(process.execPath, [sigilPath, 'doctor', '--json'], {
    env: { ...process.env, SIGIL_DATABASE_URL: '' },
  });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.pass, true);
  assert.equal('peers' in parsed.checks, false);
});

test('sigil doctor exits non-zero when --relay-url is unreachable', async () => {
  let exitCode = 0;
  let stdout = '';
  try {
    await execFileAsync(process.execPath, [sigilPath, 'doctor', '--relay-url', 'http://127.0.0.1:1', '--json'], {
      env: { ...process.env, SIGIL_DATABASE_URL: '' },
    });
  } catch (err) {
    exitCode = err.code;
    stdout = err.stdout ?? '';
  }
  assert.equal(exitCode, 1);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.pass, false);
  assert.equal(parsed.checks.relay.ok, false);
});
