import test from 'node:test';
import assert from 'node:assert/strict';
import {
  runSuitesSequentially,
  runSuitesInParallel,
  workerConnectionString,
  summarizeResults,
  parseSummary,
  clearLiveTestEnv,
  nodeTestArgs,
  defaultRunSuite,
  resolveConcurrency,
  orderSuitesByWeight,
  formatSlowestSuites,
} from './live-db-tests.mjs';
import { EventEmitter } from 'node:events';

const PASS = { tests: 1, suites: 0, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0 };

test('a timed-out suite does not resolve until its process has closed, and escalates to SIGKILL', async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
  const signals = [];
  child.kill = (signal = 'SIGTERM') => { signals.push(signal); };
  let settled = false;
  const run = defaultRunSuite('slow.test.mjs', {}, { timeoutMs: 5, killGraceMs: 5, bufferOutput: true, spawnChild: () => child })
    .then((result) => { settled = true; return result; });

  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(settled, false, 'the worker could reuse its database while the old suite was still alive');

  child.emit('close', null);
  const result = await run;
  assert.equal(result.code, 124);
  assert.equal(result.timeout, true);
});

test('runSuitesInParallel drops databases only after every worker has stopped, even when one rejects', async () => {
  const events = [];
  const run = runSuitesInParallel(['boom.test.mjs', 'slow.test.mjs'], {
    concurrency: 2,
    baseConnectionString: 'postgres://localhost:5432/sigil_test',
    createWorkerDb: async () => {},
    dropWorkerDb: async (_base, dbName) => { events.push(`drop ${dbName}`); },
    runSuite: async (file) => {
      if (file === 'boom.test.mjs') throw new Error('spawn failed');
      await new Promise((r) => setTimeout(r, 30));
      events.push('slow finished');
      return { file, code: 0, summary: PASS };
    },
  });

  await assert.rejects(run, /spawn failed/);
  assert.deepEqual(events, ['slow finished', 'drop sigil_w0_test', 'drop sigil_w1_test']);
});

test('runSuitesInParallel reports a worker database it could not drop and still drops the rest', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const dropped = [];
  await runSuitesInParallel(['a.test.mjs', 'b.test.mjs'], {
    concurrency: 2,
    baseConnectionString: 'postgres://localhost:5432/sigil_test',
    createWorkerDb: async () => {},
    dropWorkerDb: async (_base, dbName) => {
      if (dbName === 'sigil_w0_test') throw new Error('database is being accessed');
      dropped.push(dbName);
    },
    runSuite: async (file) => ({ file, code: 0, summary: PASS }),
  });

  assert.deepEqual(dropped, ['sigil_w1_test']);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /sigil_w0_test: database is being accessed/);
});

test('live suite child uses flags supported by Node 22', () => {
  assert.deepEqual(nodeTestArgs('suite.test.mjs'), ['--test', '--test-concurrency=1', 'suite.test.mjs']);
});

test('runSuitesSequentially never launches a second schema-reset suite before the first finishes', async () => {
  const files = ['fixture-a.test.mjs', 'fixture-b.test.mjs', 'fixture-c.test.mjs'];
  let active = 0;
  let maxActive = 0;
  const started = [];
  const finished = [];

  async function fakeRunSuite(file) {
    active += 1;
    maxActive = Math.max(maxActive, active);
    started.push(file);
    // Simulate the real suites' async work (DROP SCHEMA / CREATE SCHEMA,
    // migrations, queries) so a scheduler bug that fires the next suite
    // early has a window in which to actually overlap.
    await new Promise((resolve) => setTimeout(resolve, 20));
    active -= 1;
    finished.push(file);
    return { file, code: 0, summary: { tests: 1, suites: 0, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0 } };
  }

  const results = await runSuitesSequentially(files, { runSuite: fakeRunSuite });

  assert.equal(maxActive, 1, 'a second suite started before the first one finished -- schema resets could race');
  assert.deepEqual(started, files, 'suites must start in discovery order');
  assert.deepEqual(finished, files, 'suites must finish in discovery order');
  assert.equal(results.length, files.length);
});

test('runSuitesSequentially runs every suite even when an earlier one fails, so the gate reports the full picture', async () => {
  const files = ['ok-a.test.mjs', 'broken.test.mjs', 'ok-b.test.mjs'];
  const ran = [];

  async function fakeRunSuite(file) {
    ran.push(file);
    const failed = file === 'broken.test.mjs';
    return {
      file,
      code: failed ? 1 : 0,
      summary: { tests: 1, suites: 0, pass: failed ? 0 : 1, fail: failed ? 1 : 0, cancelled: 0, skipped: 0, todo: 0 }
    };
  }

  const results = await runSuitesSequentially(files, { runSuite: fakeRunSuite });

  assert.deepEqual(ran, files, 'a mid-run failure must not short-circuit remaining suites');
  const { totals, failedFiles } = summarizeResults(results);
  assert.equal(totals.tests, 3);
  assert.equal(totals.pass, 2);
  assert.equal(totals.fail, 1);
  assert.equal(failedFiles.length, 1);
  assert.equal(failedFiles[0].file, 'broken.test.mjs');
});

test('parseSummary reads node:test\'s default end-of-run summary block', () => {
  const output = [
    '✔ some test (1.2ms)',
    'ℹ tests 12',
    'ℹ suites 0',
    'ℹ pass 10',
    'ℹ fail 1',
    'ℹ cancelled 0',
    'ℹ skipped 1',
    'ℹ todo 0'
  ].join('\n');

  assert.deepEqual(parseSummary(output), {
    tests: 12, suites: 0, pass: 10, fail: 1, cancelled: 0, skipped: 1, todo: 0
  });
});

test('parseSummary returns all zeros when the summary block is missing', () => {
  assert.deepEqual(parseSummary('no summary here'), {
    tests: 0, suites: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0
  });
});

test('clearLiveTestEnv removes SIGIL_TEST_DATABASE_URL from the given env object', () => {
  const env = { SIGIL_TEST_DATABASE_URL: 'postgres://example', OTHER: 'kept' };
  clearLiveTestEnv(env);
  assert.equal('SIGIL_TEST_DATABASE_URL' in env, false);
  assert.equal(env.OTHER, 'kept');
});

test('clearLiveTestEnv is a no-op when the variable is already absent', () => {
  const env = { OTHER: 'kept' };
  assert.doesNotThrow(() => clearLiveTestEnv(env));
  assert.deepEqual(env, { OTHER: 'kept' });
});

test('parseSummary also reads TAP # summary lines produced by Node 22', () => {
  const output = [
    '# tests 8',
    '# suites 2',
    '# pass 7',
    '# fail 1',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0'
  ].join('\n');

  assert.deepEqual(parseSummary(output), {
    tests: 8, suites: 2, pass: 7, fail: 1, cancelled: 0, skipped: 0, todo: 0
  });
});

test('workerConnectionString derives isolated _test database names per worker', () => {
  const base = 'postgres://localhost:5432/sigil_test';
  assert.equal(workerConnectionString(base, 0), 'postgres://localhost:5432/sigil_w0_test');
  assert.equal(workerConnectionString(base, 3), 'postgres://localhost:5432/sigil_w3_test');
});

test('runSuitesInParallel isolates each worker to its own database and cleans up', async () => {
  const files = ['a.test.mjs', 'b.test.mjs', 'c.test.mjs', 'd.test.mjs'];
  const created = [];
  const dropped = [];
  const seenUrls = new Set();
  const activePerDb = new Map();

  const results = await runSuitesInParallel(files, {
    concurrency: 2,
    baseConnectionString: 'postgres://localhost:5432/sigil_test',
    createWorkerDb: async (_base, dbName) => { created.push(dbName); },
    dropWorkerDb: async (_base, dbName) => { dropped.push(dbName); },
    runSuite: async (file, env) => {
      const url = env.SIGIL_TEST_DATABASE_URL;
      seenUrls.add(url);
      const count = (activePerDb.get(url) ?? 0) + 1;
      activePerDb.set(url, count);
      assert.equal(count, 1, `concurrent suites shared worker database ${url}`);
      await new Promise((r) => setTimeout(r, 15));
      activePerDb.set(url, activePerDb.get(url) - 1);
      return { file, code: 0, summary: { tests: 1, suites: 0, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0 } };
    },
  });

  assert.deepEqual(created, ['sigil_w0_test', 'sigil_w1_test']);
  assert.deepEqual(dropped, ['sigil_w0_test', 'sigil_w1_test']);
  assert.equal(seenUrls.size, 2);
  assert.deepEqual(results.map((r) => r.file), files);
});

test('defaultRunSuite records elapsed durationMs on completion', async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
  const run = defaultRunSuite('fast.test.mjs', {}, { spawnChild: () => child });
  await new Promise((r) => setTimeout(r, 15));
  child.emit('close', 0);
  const result = await run;
  assert.equal(result.code, 0);
  assert.equal(typeof result.durationMs, 'number');
  assert.ok(result.durationMs >= 0);
});

test('orderSuitesByWeight orders heaviest suites first with deterministic tie-breaking', async () => {
  const weights = new Map([
    ['/repo/sigil/a.test.mjs', 100],
    ['/repo/sigil/b.test.mjs', 500],
    ['/repo/sigil/c.test.mjs', 500],
    ['/repo/sigil/d.test.mjs', 250],
  ]);
  const ordered = await orderSuitesByWeight(
    ['/repo/sigil/d.test.mjs', '/repo/sigil/a.test.mjs', '/repo/sigil/c.test.mjs', '/repo/sigil/b.test.mjs'],
    { getWeight: async (f) => weights.get(f) ?? 0 },
  );
  assert.deepEqual(ordered, [
    '/repo/sigil/b.test.mjs',
    '/repo/sigil/c.test.mjs',
    '/repo/sigil/d.test.mjs',
    '/repo/sigil/a.test.mjs',
  ]);
});

test('formatSlowestSuites sorts slowest-first and annotates non-zero exits and timeouts', () => {
  const lines = formatSlowestSuites(
    [
      { file: '/repo/sigil/fast.test.mjs', code: 0, durationMs: 42 },
      { file: '/repo/sigil/slow.test.mjs', code: 124, timeout: true, durationMs: 12500 },
      { file: '/repo/sigil/mid.test.mjs', code: 1, durationMs: 1500 },
    ],
    { rootDir: '/repo/sigil' },
  );
  assert.equal(lines.length, 3);
  assert.match(lines[0], /12\.50s\s+slow\.test\.mjs \[timeout\]$/);
  assert.match(lines[1], /1\.50s\s+mid\.test\.mjs \[exit=1\]$/);
  assert.match(lines[2], /42ms\s+fast\.test\.mjs$/);
});

test('resolveConcurrency respects SIGIL_LIVE_CONCURRENCY and caps at filesCount', () => {
  assert.equal(resolveConcurrency(1, { SIGIL_LIVE_CONCURRENCY: '8' }), 1);
  assert.equal(resolveConcurrency(10, { SIGIL_LIVE_CONCURRENCY: '6' }), 6);
  assert.equal(resolveConcurrency(3, { SIGIL_LIVE_CONCURRENCY: '6' }), 3);
  const auto = resolveConcurrency(100, {});
  assert.ok(auto >= 1 && auto <= 8);
});

test('runSuitesInParallel resets worker schema between suites on the same worker', async () => {
  const resets = [];
  const runs = [];
  await runSuitesInParallel(['a.test.mjs', 'b.test.mjs', 'c.test.mjs', 'd.test.mjs'], {
    concurrency: 2,
    baseConnectionString: 'postgres://localhost:5432/sigil_test',
    createWorkerDb: async () => {},
    dropWorkerDb: async () => {},
    resetWorkerSchema: async (workerUrl) => {
      resets.push(new URL(workerUrl).pathname);
    },
    runSuite: async (file, workerEnv) => {
      runs.push(`${file}:${new URL(workerEnv.SIGIL_TEST_DATABASE_URL).pathname}`);
      return { file, code: 0, summary: { tests: 1, suites: 0, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0 } };
    },
  });
  assert.equal(runs.length, 4);
  assert.equal(resets.length, 2);
});
