// Parallel worker runner for Sigil's live-PostgreSQL test suites.
//
// Each suite resets its `public` schema (`DROP SCHEMA public CASCADE; CREATE
// SCHEMA public`), so suites cannot share a single database concurrently.
// To parallelize safely, we provision one isolated disposable `*_test` database
// per worker on the PostgreSQL instance and schedule suites across workers via
// a work queue, while keeping `--test-concurrency=1` inside each worker.
import { spawn } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { assertDisposableTestDatabase } from './assert-disposable-test-db.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const sigilRoot = path.resolve(here, '..');

const LIVE_SUITE_MARKER = 'process.env.SIGIL_TEST_DATABASE_URL';
const DEFAULT_READINESS_TIMEOUT_MS = 30_000;
const DEFAULT_READINESS_POLL_MS = 500;
const DEFAULT_SUITE_TIMEOUT_MS = 120_000;
const DEFAULT_KILL_GRACE_MS = 5_000;

const EMPTY_SUMMARY = { tests: 0, suites: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };

// A file counts as a "DB-resetting suite" if it reads SIGIL_TEST_DATABASE_URL
// directly -- that's the same gate the suites themselves use to skip when no
// live database is configured, so it can't drift out of sync with them.
export async function discoverLiveSuites(rootDir = sigilRoot) {
  const found = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.name.endsWith('.test.mjs')) continue;
      const contents = await readFile(full, 'utf8');
      if (contents.includes(LIVE_SUITE_MARKER)) found.push(full);
    }
  }
  await walk(rootDir);
  return found.sort();
}

export async function waitForPostgresReady(connectionString, {
  timeoutMs = DEFAULT_READINESS_TIMEOUT_MS,
  pollMs = DEFAULT_READINESS_POLL_MS
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    const pool = new pg.Pool({ connectionString, max: 1 });
    try {
      await pool.query('SELECT 1');
      await pool.end();
      return;
    } catch (err) {
      lastError = err;
      await pool.end().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
  throw new Error(`PostgreSQL not ready after ${timeoutMs}ms: ${lastError?.message ?? 'unknown error'}`);
}

const SUMMARY_LINE = /^(?:ℹ|#)\s+(tests|suites|pass|fail|cancelled|skipped|todo)\s+(\d+)$/;

// node:test's default reporter always prints this block at the end of a run,
// regardless of which reporter flags are set, so scraping it needs no extra
// `--test-reporter` wiring and can't diverge from what a human sees.
export function parseSummary(output) {
  const summary = { ...EMPTY_SUMMARY };
  for (const rawLine of output.split('\n')) {
    const match = SUMMARY_LINE.exec(rawLine.trim());
    if (match) summary[match[1]] = Number(match[2]);
  }
  return summary;
}

export function nodeTestArgs(file) {
  return ['--test', '--test-concurrency=1', file];
}

export function defaultRunSuite(file, env, {
  timeoutMs = Number(env.SIGIL_LIVE_SUITE_TIMEOUT_MS ?? DEFAULT_SUITE_TIMEOUT_MS),
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  bufferOutput = false,
  spawnChild = spawn,
} = {}) {
  return new Promise((resolve, reject) => {
    const startedAt = performance.now();
    let stdout = '';
    let stderr = '';
    const child = spawnChild(process.execPath, nodeTestArgs(file), { env, cwd: sigilRoot });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (!bufferOutput) {
        try { process.stdout.write(chunk); } catch (error) { if (error.code !== 'EPIPE') throw error; }
      }
    });
    child.stderr.on('data', (chunk) => {
      if (bufferOutput) {
        stderr += chunk;
      } else {
        try { process.stderr.write(chunk); } catch (error) { if (error.code !== 'EPIPE') throw error; }
      }
    });
    // A timed-out suite stays unresolved until its `node --test` process closes.
    // A per-file child that outlives it can still be connected to the database.
    let timedOut = false;
    let killTimer;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      killTimer = setTimeout(() => {
        child.kill('SIGKILL');
        // A surviving grandchild can hold the pipes open, which blocks 'close'.
        child.stdout.destroy?.();
        child.stderr.destroy?.();
      }, killGraceMs);
    }, timeoutMs);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      if (bufferOutput) {
        const rel = path.relative(sigilRoot, file);
        try {
          process.stdout.write(`\n--- [${rel}] (exit=${timedOut ? 'timeout' : code}, ${durationMs}ms) ---\n${stdout}`);
          if (stderr) process.stderr.write(stderr);
        } catch (error) { if (error.code !== 'EPIPE') throw error; }
      }
      const result = { file, code: timedOut ? 124 : code, durationMs, summary: parseSummary(stdout) };
      resolve(timedOut ? { ...result, timeout: true } : result);
    });
  });
}

export function resolveConcurrency(filesCount, env = process.env) {
  if (filesCount <= 1) return Math.max(1, filesCount);
  const raw = env.SIGIL_LIVE_CONCURRENCY;
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1) return Math.min(parsed, filesCount);
  }
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : 4;
  // Each suite's pg.Pool uses max: 10 connections; capping at 8 keeps peak
  // connections (80) safely under PostgreSQL's default max_connections (100).
  return Math.min(8, Math.max(1, cpus), filesCount);
}

// LPT scheduling: order heaviest suites first (using file size as a fast,
// deterministic proxy for test count and migration/query volume) so slow
// suites start immediately instead of creating a straggler tail at the end.
export async function orderSuitesByWeight(files, {
  getWeight = async (file) => {
    try {
      return (await stat(file)).size;
    } catch {
      return 0;
    }
  },
} = {}) {
  const weighted = await Promise.all(
    files.map(async (file) => ({ file, weight: await getWeight(file) })),
  );
  weighted.sort((a, b) => (b.weight - a.weight) || a.file.localeCompare(b.file));
  return weighted.map((entry) => entry.file);
}

export function workerDatabaseName(baseDbName, workerIndex) {
  const prefix = baseDbName.replace(/_test$/, '');
  const candidate = `${prefix}_w${workerIndex}_test`;
  if (!/^[a-zA-Z0-9_]+$/.test(candidate)) {
    throw new Error(`Unsafe worker database name: ${candidate}`);
  }
  return candidate;
}

export function workerConnectionString(baseConnectionString, workerIndex) {
  const url = new URL(baseConnectionString);
  const baseDbName = url.pathname.replace(/^\//, '');
  url.pathname = `/${workerDatabaseName(baseDbName, workerIndex)}`;
  return url.toString();
}

export async function defaultCreateWorkerDb(baseConnectionString, dbName, { pool: sharedPool } = {}) {
  if (!/^[a-zA-Z0-9_]+$/.test(dbName)) throw new Error(`Invalid database name: ${dbName}`);
  const pool = sharedPool ?? new pg.Pool({ connectionString: baseConnectionString, max: 1 });
  try {
    await pool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() =>
      pool.query(`DROP DATABASE IF EXISTS "${dbName}"`)
    );
    await pool.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    if (!sharedPool) await pool.end().catch(() => {});
  }
}

export async function defaultDropWorkerDb(baseConnectionString, dbName, { pool: sharedPool } = {}) {
  if (!/^[a-zA-Z0-9_]+$/.test(dbName)) return;
  const pool = sharedPool ?? new pg.Pool({ connectionString: baseConnectionString, max: 1 });
  try {
    await pool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() =>
      pool.query(`DROP DATABASE IF EXISTS "${dbName}"`)
    );
  } finally {
    if (!sharedPool) await pool.end().catch(() => {});
  }
}

// The `for...of` + `await` here is load-bearing when concurrency === 1: it's
// what guarantees suite N+1 cannot start until suite N's process has exited.
// All suites run (a failure doesn't short-circuit the rest) so the final report
// always reflects the full gate, not a partial one.
export async function runSuitesSequentially(files, { runSuite = defaultRunSuite, env = process.env } = {}) {
  const results = [];
  for (const file of files) {
    results.push(await runSuite(file, env));
  }
  return results;
}

export async function defaultResetWorkerSchema(workerConnectionString) {
  assertDisposableTestDatabase(workerConnectionString);
  const pool = new pg.Pool({ connectionString: workerConnectionString, max: 1 });
  try {
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
  } finally {
    await pool.end().catch(() => {});
  }
}

export async function runSuitesInParallel(files, {
  concurrency = resolveConcurrency(files.length),
  baseConnectionString,
  createWorkerDb = defaultCreateWorkerDb,
  dropWorkerDb = defaultDropWorkerDb,
  resetWorkerSchema = createWorkerDb === defaultCreateWorkerDb ? defaultResetWorkerSchema : null,
  runSuite = defaultRunSuite,
  env = process.env,
} = {}) {
  if (concurrency <= 1 || files.length <= 1 || !baseConnectionString) {
    return runSuitesSequentially(files, { runSuite, env });
  }

  const createdDbs = [];
  const workerUrls = [];
  const useSharedCreatePool = createWorkerDb === defaultCreateWorkerDb;
  const createPool = useSharedCreatePool
    ? new pg.Pool({ connectionString: baseConnectionString, max: 1 })
    : null;
  try {
    // Keep CREATE DATABASE sequential: concurrent CREATE DATABASE calls share
    // template1 and can fail with "source database template1 is being accessed".
    for (let i = 0; i < concurrency; i++) {
      const workerUrl = workerConnectionString(baseConnectionString, i);
      assertDisposableTestDatabase(workerUrl);
      const dbName = new URL(workerUrl).pathname.replace(/^\//, '');
      await (useSharedCreatePool
        ? defaultCreateWorkerDb(baseConnectionString, dbName, { pool: createPool })
        : createWorkerDb(baseConnectionString, dbName));
      createdDbs.push(dbName);
      workerUrls.push(workerUrl);
    }
  } catch (err) {
    await dropWorkerDbs(baseConnectionString, createdDbs, dropWorkerDb);
    console.warn(`Could not provision ${concurrency} worker databases (${err.message}); falling back to sequential execution.`);
    return runSuitesSequentially(files, { runSuite, env });
  } finally {
    if (createPool) await createPool.end().catch(() => {});
  }

  const results = new Array(files.length);
  let nextIndex = 0;
  try {
    // allSettled, not all: cleanup must not drop databases under workers that
    // are still running when a sibling rejects.
    const workers = await Promise.allSettled(workerUrls.map(async (workerUrl) => {
      const workerEnv = { ...env, SIGIL_TEST_DATABASE_URL: workerUrl };
      let ranOnWorker = false;
      while (true) {
        const idx = nextIndex++;
        if (idx >= files.length) break;
        if (ranOnWorker && resetWorkerSchema) {
          await resetWorkerSchema(workerUrl);
        }
        ranOnWorker = true;
        results[idx] = await runSuite(files[idx], workerEnv, { bufferOutput: true });
      }
    }));
    const rejected = workers.find((worker) => worker.status === 'rejected');
    if (rejected) throw rejected.reason;
    return results;
  } finally {
    await dropWorkerDbs(baseConnectionString, createdDbs, dropWorkerDb);
  }
}

async function dropWorkerDbs(baseConnectionString, dbNames, dropWorkerDb) {
  if (dbNames.length === 0) return;
  const useSharedDropPool = dropWorkerDb === defaultDropWorkerDb;
  const dropPool = useSharedDropPool
    ? new pg.Pool({ connectionString: baseConnectionString, max: Math.min(dbNames.length, 4) })
    : null;
  try {
    await Promise.allSettled(
      dbNames.map((dbName) =>
        (useSharedDropPool
          ? defaultDropWorkerDb(baseConnectionString, dbName, { pool: dropPool })
          : dropWorkerDb(baseConnectionString, dbName)
        ).catch((err) => {
          console.warn(`Could not drop worker database ${dbName}: ${err.message}`);
        })
      ),
    );
  } finally {
    if (dropPool) await dropPool.end().catch(() => {});
  }
}

export function formatDurationMs(durationMs) {
  const ms = Math.max(0, Math.round(durationMs ?? 0));
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms}ms`;
}

export function formatSlowestSuites(results, { rootDir = sigilRoot } = {}) {
  return [...results]
    .sort((a, b) => ((b.durationMs ?? 0) - (a.durationMs ?? 0)) || a.file.localeCompare(b.file))
    .map((r) => {
      const rel = path.relative(rootDir, r.file);
      const status = r.timeout ? ' [timeout]' : r.code !== 0 ? ` [exit=${r.code}]` : '';
      return `  ${formatDurationMs(r.durationMs).padStart(8)}  ${rel}${status}`;
    });
}

export function summarizeResults(results) {
  const totals = { ...EMPTY_SUMMARY };
  for (const result of results) {
    for (const key of Object.keys(totals)) totals[key] += result.summary?.[key] ?? 0;
  }
  const failedFiles = results.filter((r) => r.code !== 0);
  return { totals, failedFiles };
}

export function clearLiveTestEnv(env = process.env) {
  delete env.SIGIL_TEST_DATABASE_URL;
}

export async function main() {
  const connectionString = process.env.SIGIL_TEST_DATABASE_URL;
  if (!connectionString) {
    console.error('SIGIL_TEST_DATABASE_URL is not set; the live PostgreSQL test gate requires it.');
    process.exitCode = 1;
    return;
  }
  try {
    assertDisposableTestDatabase(connectionString);
    console.log('Waiting for PostgreSQL readiness...');
    await waitForPostgresReady(connectionString);

    const discovered = await discoverLiveSuites();
    if (discovered.length === 0) {
      console.error('No live PostgreSQL suites discovered (expected files referencing SIGIL_TEST_DATABASE_URL).');
      process.exitCode = 1;
      return;
    }
    const files = await orderSuitesByWeight(discovered);
    const concurrency = resolveConcurrency(files.length, process.env);
    console.log(`Live PostgreSQL test gate: running ${files.length} schema-resetting suite(s) across ${concurrency} worker(s) (LPT order).`);
    for (const file of files) console.log(`  - ${path.relative(sigilRoot, file)}`);

    const gateStartedAt = performance.now();
    const results = await runSuitesInParallel(files, {
      concurrency,
      baseConnectionString: connectionString,
      env: process.env,
    });
    const gateDurationMs = Math.max(0, Math.round(performance.now() - gateStartedAt));
    const { totals, failedFiles } = summarizeResults(results);

    console.log('--- Suite durations (slowest first) ---');
    for (const line of formatSlowestSuites(results)) console.log(line);

    console.log('--- Live PostgreSQL test gate summary ---');
    for (const [key, value] of Object.entries(totals)) console.log(`${key}: ${value}`);
    console.log(`duration: ${formatDurationMs(gateDurationMs)}`);
    console.log(`files: ${results.length}`);
    console.log(`failed files: ${failedFiles.length}${failedFiles.length ? ' (' + failedFiles.map((r) => path.relative(sigilRoot, r.file) + (r.timeout ? ' [timeout]' : '')).join(', ') + ')' : ''}`);

    process.exitCode = (failedFiles.length > 0 || totals.fail > 0) ? 1 : 0;
  } finally {
    clearLiveTestEnv(process.env);
  }
}

const isDirectRun = (() => {
  try {
    return process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  main();
}
