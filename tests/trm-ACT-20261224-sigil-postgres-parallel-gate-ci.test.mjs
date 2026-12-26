/**
 * TRM TDD Test Contract: ACT-20261224-sigil-postgres-parallel-gate-ci
 * Intent: Triage Linux Node 22/24 and Autonomous PR policy CI failures on sigil PR 06c81dd (parallelize live PostgreSQL gate).
 * Target: sigil
 * Issue: https://github.com/sorensencc-dotcom/sigil/issues/478
 * Merge Risk: MEDIUM (score: 1.53)
 *
 * Acceptance Criteria:
 * - Diagnose the 2 annotations each on Linux - Node 22.x, Linux - Node 24.x, and Autonomous PR policy in run 51700273407.
 * - Verify isolated worker DB cleanup and connection pooling behavior on Linux runners.
 * - Re-run and confirm all required checks pass before merging PR 06c81dd.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { assertPassingGates } from '../sigil/scripts/autonomous-pr-policy.mjs';
import { runSuitesInParallel, workerConnectionString } from '../sigil/scripts/live-db-tests.mjs';

test('a failed Linux job alone fails the Autonomous PR policy gate', () => {
  assert.throws(
    () => assertPassingGates({ 'secret-scan': 'success', 'test-linux': 'failure', 'test-windows': 'success' }),
    /AUTONOMOUS_PR_CI_GATE_FAILED: test-linux=failure$/,
  );
});

test('every suite runs against a worker database, never the base database', async () => {
  const base = 'postgres://localhost:5432/sigil_test';
  const seen = new Set();
  await runSuitesInParallel(['a.test.mjs', 'b.test.mjs'], {
    concurrency: 2,
    baseConnectionString: base,
    createWorkerDb: async () => {},
    dropWorkerDb: async () => {},
    runSuite: async (file, env) => {
      seen.add(env.SIGIL_TEST_DATABASE_URL);
      return { file, code: 0 };
    },
  });
  assert.deepEqual([...seen].sort(), [workerConnectionString(base, 0), workerConnectionString(base, 1)]);
});
