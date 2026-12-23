import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { REQUIRED_READ_ONLY_COMMANDS, assertPassingGates, assertReadOnlyCommands, changedLinesFromNumstat } from '../sigil/scripts/autonomous-pr-policy.mjs';
import { isLoopbackHost, isPublicHost } from '../sigil/contracts/v1/loopback-host.mjs';

const workflow = fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');

test('Linux Node 24 CI runs the audit, unit, read-only, web-build, and live gates', () => {
  const linux = workflow.split(/^  test-windows:/m)[0];
  assert.match(linux, /matrix:\n\s+node-version: \[22\.x, 24\.x\]/);
  assert.match(linux, /npm run audit:jcs/);
  assert.match(linux, /npm test/);
  assert.match(linux, /git diff --exit-code -- \./);
  assert.match(linux, /npm --prefix packages\/sigil-rooms-web ci && npm --prefix packages\/sigil-rooms-web run build/);
  assert.match(linux, /npm run test:live/);
  assert.ok(linux.indexOf('packages/sigil-rooms-web run build') < linux.indexOf('npm run test:live'));
});

test('main workflow defines all quality-gate jobs and keeps required matrix jobs alive', () => {
  for (const name of ['secret-scan', 'changes', 'test-linux', 'test-windows', 'web', 'relay-jobs-verification', 'formal-verification', 'autonomous-pr-policy']) assert.match(workflow, new RegExp('^  ' + name + ':', 'm'));
  assert.equal((workflow.match(/node-version: \[22\.x, 24\.x\]/g) ?? []).length, 2);
  for (const name of ['test-linux', 'test-windows']) {
    const start = workflow.search(new RegExp('^  ' + name + ':', 'm'));
    assert.ok(start > -1, name);
    const rest = workflow.slice(start + 1);
    const next = rest.search(/^  [\w-]+:\s*$/m);
    const block = next < 0 ? rest : rest.slice(0, next);
    assert.doesNotMatch(block, /^    if:/m);
    assert.match(block, /needs: changes/);
  }
});

test('autonomous PR policy requires the read-only gates and rejects failed required jobs', () => {
  assert.deepEqual(REQUIRED_READ_ONLY_COMMANDS, ['npm run audit:jcs', 'npm test']);
  assert.equal(assertReadOnlyCommands(REQUIRED_READ_ONLY_COMMANDS), true);
  assert.equal(assertPassingGates({ 'secret-scan': { result: 'success' }, 'test-linux': { result: 'success' }, 'test-windows': { result: 'success' }, web: { result: 'skipped' }, 'relay-jobs-verification': { result: 'skipped' }, 'formal-verification': { result: 'success' } }), true);
  assert.throws(() => assertPassingGates({ 'secret-scan': 'success', 'test-linux': 'failure', 'test-windows': 'success' }), /AUTONOMOUS_PR_CI_GATE_FAILED: test-linux=failure/);
});

test('autonomous PR policy counts numstat changes without trusting malformed lines', () => {
  assert.equal(changedLinesFromNumstat('4\t3\tfile.mjs\nmalformed\n0\t2\tdocs.md\n'), 9);
});

test('loopback host checks handle IPv4-mapped IPv6 without broadening exact-host checks', () => {
  assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackHost('[::ffff:127.0.0.1]'), true);
  assert.equal(isPublicHost('::ffff:127.0.0.1'), false);
  assert.equal(isPublicHost('::ffff:8.8.8.8'), true);
});
