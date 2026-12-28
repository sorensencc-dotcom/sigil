import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { assertAutomatedPrSize, assertPassingGates, assertReadOnlyCommands, isAutomatedPullRequest } from '../sigil/scripts/autonomous-pr-policy.mjs';

const workflow = fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const fixtureSources = [
  fs.readFileSync(new URL('../sigil/relay/v1/board-notify.test.mjs', import.meta.url), 'utf8'),
  fs.readFileSync(new URL('../sigil/relay/v1/board-notify.pg.test.mjs', import.meta.url), 'utf8'),
];

test('board-notify fixtures do not contain credential-shaped literals', () => {
  for (const source of fixtureSources) {
    assert.doesNotMatch(source, /(?:secret|token|api[_-]?key|password)\s*[:=]\s*["'][^"']{8,}["']/i);
    assert.doesNotMatch(source, /credential-shaped-fixture/);
  }
});

test('autonomous policy identifies the factory PR and enforces its size cap', () => {
  assert.equal(isAutomatedPullRequest({ eventName: 'pull_request', pullRequest: { user: { type: 'Bot' }, labels: [] } }), true);
  assert.deepEqual(assertAutomatedPrSize({ automated: true, changedLines: 500 }), { allowed: true, changedLines: 500, splitRequired: false });
  assert.throws(() => assertAutomatedPrSize({ automated: true, changedLines: 501 }), /AUTOMATED_PR_TOO_LARGE/);
});

test('autonomous policy requires read-only commands and every required CI gate', () => {
  assert.equal(assertReadOnlyCommands(['npm run audit:jcs', 'npm test']), true);
  assert.equal(assertPassingGates({
    'secret-scan': { result: 'success' },
    'test-linux': { result: 'success' },
    'test-windows': { result: 'success' },
    web: { result: 'skipped' },
    'relay-jobs-verification': { result: 'skipped' },
    'formal-verification': { result: 'success' },
  }), true);
  assert.throws(() => assertPassingGates({ 'secret-scan': 'failure', 'test-linux': 'success', 'test-windows': 'success' }), /AUTONOMOUS_PR_CI_GATE_FAILED: secret-scan=failure/);
});

test('CI wires the autonomous policy after secret scanning and supplies both read-only gates', () => {
  assert.match(workflow, /needs: \[secret-scan, test-linux, test-windows, web, relay-jobs-verification, formal-verification\]/);
  assert.match(workflow, /AUTONOMOUS_PR_READ_ONLY_COMMANDS: npm run audit:jcs,npm test/);
  assert.match(workflow, /AUTONOMOUS_PR_GATE_RESULTS: \$\{\{ toJSON\(needs\) \}\}/);
});
