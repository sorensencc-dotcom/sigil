import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renameWithRetry, writeFileAtomic, writeFileAtomicSync } from './atomic-write.mjs';

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-atomic-write-'));

test('writeFileAtomicSync replaces the file, creates the parent, and leaves no temp file', () => {
  const dir = tempDir();
  const target = path.join(dir, 'nested', 'state.json');
  writeFileAtomicSync(target, 'one');
  writeFileAtomicSync(target, 'two');
  assert.equal(fs.readFileSync(target, 'utf8'), 'two');
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ['state.json']);
});

test('writeFileAtomic replaces the file and leaves no temp file', async () => {
  const dir = tempDir();
  const target = path.join(dir, 'state.json');
  await writeFileAtomic(target, 'one');
  await writeFileAtomic(target, 'two');
  assert.equal(fs.readFileSync(target, 'utf8'), 'two');
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
});

test('a failed rename keeps the old file and removes the temp file', () => {
  const dir = tempDir();
  const target = path.join(dir, 'state.json');
  fs.writeFileSync(target, 'old');
  const rename = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
  assert.throws(() => writeFileAtomicSync(target, 'new', { rename }), { code: 'EACCES' });
  assert.equal(fs.readFileSync(target, 'utf8'), 'old');
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
});

test('writeFileAtomicSync applies the requested mode', { skip: process.platform === 'win32' }, () => {
  const target = path.join(tempDir(), 'registry.json');
  writeFileAtomicSync(target, '{}', { mode: 0o600 });
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
});

test('renameWithRetry retries EPERM/EBUSY then succeeds; other errors immediate', () => {
  let attempts = 0;
  renameWithRetry('a', 'b', {
    attempts: 5,
    sleepSync: () => {},
    rename: () => {
      attempts += 1;
      if (attempts < 3) {
        const err = new Error('busy');
        err.code = attempts === 1 ? 'EPERM' : 'EBUSY';
        throw err;
      }
    },
  });
  assert.equal(attempts, 3);

  attempts = 0;
  assert.throws(
    () => renameWithRetry('a', 'b', {
      attempts: 2,
      sleepSync: () => {},
      rename: () => {
        attempts += 1;
        const err = new Error('busy');
        err.code = 'EPERM';
        throw err;
      },
    }),
    (error) => error.code === 'EPERM',
  );
  assert.equal(attempts, 2);

  attempts = 0;
  assert.throws(
    () => renameWithRetry('a', 'b', {
      attempts: 5,
      sleepSync: () => {},
      rename: () => {
        attempts += 1;
        const err = new Error('nope');
        err.code = 'ENOENT';
        throw err;
      },
    }),
    (error) => error.code === 'ENOENT',
  );
  assert.equal(attempts, 1);
});

// Every temp-file-then-rename in sigil/ goes through this module, so a copy cannot
// drift (no Windows EPERM/EBUSY retry, a temp name two writers share, a temp file
// left behind). A module whose file system is injected for tests is listed here
// with the reason it cannot import this one.
const RENAME_ALLOWED = new Map([
  ['sigil/relay/v1/atomic-write.mjs', 'the helper itself'],
  ['sigil/cli/phase7-setup-storage.mjs', 'writes through an injected Windows fs adapter so its tests run on any OS'],
]);
const RENAME_CALL = /\brenameSync\s*\(|\bfs(?:p|\.promises)?\.rename\s*\(|import\s*\{[^}]*\brename(?:Sync)?\b[^}]*\}\s*from\s*['"](?:node:)?fs(?:\/promises)?['"]/;
const root = fileURLToPath(new URL('../../../', import.meta.url));

function findHandRolledRenames(rootDir) {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!/\.(?:mjs|js|cjs)$/.test(entry.name) || entry.name.includes('.test.')) continue;
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      if (RENAME_ALLOWED.has(rel)) continue;
      const code = fs.readFileSync(full, 'utf8').split('\n').filter((line) => !/^\s*(\/\/|\*)/.test(line)).join('\n');
      if (RENAME_CALL.test(code)) found.push(rel);
    }
  };
  walk(path.join(rootDir, 'sigil'));
  return found;
}

test('no module outside atomic-write.mjs renames files itself', () => {
  const found = findHandRolledRenames(process.env.ATOMIC_WRITE_SCAN_ROOT ?? root);
  assert.deepEqual(found, [], `hand-rolled file rename in ${found.join(', ')}: use writeFileAtomic or writeFileAtomicSync (or renameWithRetry for a plain move) from sigil/relay/v1/atomic-write.mjs`);
});
