import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  archiveGithubAudit,
  parseArgs,
  pruneOldSnapshots,
  validateKeepDays,
  validateRepo,
} from './archive-github-audit.mjs';

test('validateRepo accepts owner/repo and rejects invalid slugs', () => {
  assert.equal(validateRepo('sorensencc-dotcom/sigil'), 'sorensencc-dotcom/sigil');
  assert.throws(() => validateRepo('not-a-slug'), /Invalid repository slug/);
  assert.throws(() => validateRepo('a/b/c'), /Invalid repository slug/);
});

test('validateKeepDays enforces >30-day retention', () => {
  assert.equal(validateKeepDays(31), 31);
  assert.equal(validateKeepDays(35), 35);
  assert.throws(() => validateKeepDays(30), /keepDays must be an integer >= 31/);
  assert.throws(() => validateKeepDays(7), /keepDays must be an integer >= 31/);
});

test('parseArgs reads flags and env defaults', () => {
  const parsed = parseArgs(['--out-dir', '/tmp/audit'], { SIGIL_GITHUB_REPO: 'octo/repo' });
  assert.deepEqual(parsed, {
    help: false,
    repo: 'octo/repo',
    outDir: '/tmp/audit',
    keepDays: 35,
  });
  assert.throws(() => parseArgs([], {}), /Missing output directory/);
});

test('archiveGithubAudit writes snapshot and prunes files older than keepDays', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-gh-audit-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'github-audit-2026-10-01.json'), '{}');
    fs.writeFileSync(path.join(tmpDir, 'github-audit-2026-12-20.json'), '{}');
    fs.writeFileSync(path.join(tmpDir, 'unrelated.json'), '{}');

    const endpoints = [];
    const result = archiveGithubAudit({
      repo: 'sorensencc-dotcom/sigil',
      outDir: tmpDir,
      keepDays: 35,
      now: new Date('2026-12-30T14:00:00.000Z'),
      fetchJson: (endpoint) => {
        endpoints.push(endpoint);
        if (endpoint.includes('/actions/runs')) return { workflow_runs: [{ id: 1 }] };
        return [{ id: endpoint }];
      },
    });

    assert.equal(endpoints.length, 4);
    assert.equal(path.basename(result.targetPath), 'github-audit-2026-12-30.json');
    assert.deepEqual(result.pruned, ['github-audit-2026-10-01.json']);
    assert.ok(fs.existsSync(path.join(tmpDir, 'github-audit-2026-12-20.json')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'unrelated.json')));

    const saved = JSON.parse(fs.readFileSync(result.targetPath, 'utf8'));
    assert.equal(saved.schema, 'sigil.github-audit.v1');
    assert.equal(saved.repo, 'sorensencc-dotcom/sigil');
    assert.equal(saved.keepDays, 35);
    assert.deepEqual(saved.workflowRuns, [{ id: 1 }]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pruneOldSnapshots is a no-op when all snapshots are within keepDays', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-gh-prune-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'github-audit-2026-12-25.json'), '{}');
    const removed = pruneOldSnapshots(tmpDir, 35, new Date('2026-12-30T00:00:00.000Z'));
    assert.deepEqual(removed, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
