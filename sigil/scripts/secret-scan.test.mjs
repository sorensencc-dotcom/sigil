import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCANNER = fileURLToPath(new URL('./secret-scan.mjs', import.meta.url));
// Split so the scanner does not flag this file.
const KEY = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
// Above the 1 MiB default maxBuffer of execFileSync.
const PADDING = `${'x'.repeat(2 * 1024 * 1024)}\n`;

// Under a git hook, inherited GIT_DIR or GIT_INDEX_FILE would point at the real repo.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
const repos = [];
after(() => repos.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

function scan(files, arrange = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-secret-scan-'));
  repos.push(dir);
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' });
  git('init', '-q');
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  git('add', '-A');
  arrange(git);
  return spawnSync(process.execPath, [SCANNER], { cwd: dir, env, encoding: 'utf8' });
}

test('blocks a key in a staged file larger than 1 MiB', () => {
  const result = scan({ 'big.txt': `${PADDING}${KEY}\n` });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /big\.txt: aws-access-key-id/);
});

test('passes clean staged files, including a large one', () => {
  const result = scan({ 'big.txt': PADDING, 'small.txt': 'hello\n' });
  assert.equal(result.status, 0, result.stderr);
});

test('blocks a key in a file whose name git would quote', () => {
  const result = scan({ 'clé.txt': `${KEY}\n` });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /clé\.txt: aws-access-key-id/);
});

test('fails when a staged file cannot be read', () => {
  const result = scan({ 'gone.txt': 'hello\n' }, (git) => {
    git('update-index', '--add', '--cacheinfo', `100644,${'1'.repeat(40)},gone.txt`);
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /gone\.txt/);
});

test('ignores a staged submodule entry, which has no content to scan', () => {
  const result = scan({ 'small.txt': 'hello\n' }, (git) => {
    git('update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},sub`);
  });
  assert.equal(result.status, 0, result.stderr);
});

test('blocks a key added to a file renamed in the same commit', () => {
  const body = `${'line\n'.repeat(40)}`;
  const result = scan({ 'old.txt': body }, (git) => {
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'base');
    git('mv', 'old.txt', 'new.txt');
    fs.appendFileSync(path.join(git('rev-parse', '--show-toplevel').trim(), 'new.txt'), `${KEY}\n`);
    git('add', 'new.txt');
    assert.match(git('diff', '--cached', '--name-status'), /^R\d+\told\.txt\tnew\.txt$/m);
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /new\.txt: aws-access-key-id/);
});

test('blocks a key in a file that replaced a symlink', () => {
  const result = scan({ 'small.txt': 'hello\n' }, (git) => {
    git('update-index', '--add', '--cacheinfo', `120000,${git('hash-object', '-w', 'small.txt').trim()},link`);
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'base');
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: git('rev-parse', '--show-toplevel').trim(), env, input: `${KEY}\n`, encoding: 'utf8' }).trim();
    git('update-index', '--cacheinfo', `100644,${blob},link`);
    assert.match(git('diff', '--cached', '--name-status'), /^T\tlink$/m);
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /link: aws-access-key-id/);
});
