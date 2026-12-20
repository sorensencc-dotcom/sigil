import fs from 'node:fs';

// Design sources: https://siddhantkhare.com/writing/what-happens-after-an-agent-pull-request-merges
// and https://www.agentmail.to/resources/reports/technical-report
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_AUTOMATED_PR_LINES,
  REQUIRED_READ_ONLY_COMMANDS,
  assertAutomatedPrSize,
  assertPassingGates,
  assertReadOnlyCommands,
  changedLinesFromNumstat,
  isAutomatedPullRequest,
} from '../sigil/scripts/autonomous-pr-policy.mjs';

test('identifies bot and explicitly autonomous PRs', () => {
  assert.equal(isAutomatedPullRequest({ eventName: 'pull_request', pullRequest: { user: { type: 'Bot' } } }), true);
  assert.equal(isAutomatedPullRequest({ eventName: 'pull_request', pullRequest: { user: { type: 'User' }, labels: [{ name: 'autonomous-agent' }] } }), true);
  assert.equal(isAutomatedPullRequest({ eventName: 'pull_request', pullRequest: { user: { type: 'User' }, labels: [{ name: 'documentation' }] } }), false);
});

test('counts additions and deletions while ignoring binary numstat rows', () => {
  assert.equal(changedLinesFromNumstat('3\t4\tsrc/a.mjs\n-\t-\timage.png\n2\t1\tsrc/b.mjs\n'), 10);
});

test('allows an automated PR at the 500-line cap and rejects larger PRs for splitting', () => {
  assert.equal(assertAutomatedPrSize({ automated: true, changedLines: MAX_AUTOMATED_PR_LINES }).allowed, true);
  assert.throws(
    () => assertAutomatedPrSize({ automated: true, changedLines: MAX_AUTOMATED_PR_LINES + 1 }),
    /AUTOMATED_PR_TOO_LARGE.*split the PR before merge review/,
  );
  assert.equal(assertAutomatedPrSize({ automated: false, changedLines: 10_000 }).allowed, true);
});

test('requires the read-only audit and unit-test commands', () => {
  assert.equal(assertReadOnlyCommands(REQUIRED_READ_ONLY_COMMANDS), true);
  assert.throws(() => assertReadOnlyCommands(['npm test']), /READ_ONLY_GATE_MISSING/);
});

test('requires every applicable CI gate to pass or be skipped', () => {
  assert.equal(assertPassingGates({ 'secret-scan': 'success', 'test-linux': 'success', 'test-windows': 'success', web: 'skipped' }), true);
  assert.throws(() => assertPassingGates({ 'secret-scan': 'success', 'test-linux': 'failure', 'test-windows': 'success' }), /CI_GATE_FAILED.*test-linux=failure/);
  assert.throws(() => assertPassingGates({ 'secret-scan': 'success', 'test-linux': 'skipped', 'test-windows': 'success' }), /CI_GATE_FAILED.*test-linux=skipped/);
});


test('CI wires the autonomous policy after all applicable gates and verifies read-only execution', () => {
  const workflow = fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.match(workflow, /autonomous-pr-policy:/);
  assert.match(workflow, /if: always\(\) && github\.event_name == 'pull_request'/);
  assert.match(workflow, /needs: \[secret-scan, test-linux, test-windows, web, relay-jobs-verification, formal-verification\]/);
  assert.match(workflow, /AUTONOMOUS_PR_READ_ONLY_COMMANDS: npm run audit:jcs,npm test/);
  assert.match(workflow, /AUTONOMOUS_PR_GATE_RESULTS: \$\{\{ toJSON\(needs\) \}\}/);
  assert.equal((workflow.match(/Verify test suites were read-only/g) ?? []).length, 3);
});
