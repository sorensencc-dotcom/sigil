import test from 'node:test';
import assert from 'node:assert/strict';
import { runQuotaUsagePass, startQuotaUsageSweep } from './quota-usage-sweep.mjs';

test('a pass deletes counters older than an hour', async () => {
  const cutoffs = [];
  const repository = { deleteQuotaUsageBefore: async (cutoff) => { cutoffs.push(cutoff.toISOString()); return 3; } };
  assert.equal(await runQuotaUsagePass({ repository, now: new Date('2030-01-02T03:04:05.000Z') }), 3);
  assert.deepEqual(cutoffs, ['2030-01-02T02:04:05.000Z']);
});

test('a repository without the method is left alone', async () => {
  assert.equal(await runQuotaUsagePass({ repository: {} }), 0);
});

test('a failed pass is logged and the next one still runs', async () => {
  const errors = []; const second = Promise.withResolvers(); let passes = 0;
  const sweep = startQuotaUsageSweep({
    intervalMs: 5,
    repository: { deleteQuotaUsageBefore: async () => { passes += 1; if (passes === 1) throw new Error('down'); second.resolve(); return 0; } },
    logger: { error: (entry) => errors.push(entry) },
  });
  // The sweep's own timer does not keep the process alive, so this one must.
  const alive = setTimeout(() => second.reject(new Error('no second pass')), 5_000);
  await second.promise;
  clearTimeout(alive);
  sweep.stop();
  assert.deepEqual(errors, ['quota usage sweep pass failed: down']);
});
