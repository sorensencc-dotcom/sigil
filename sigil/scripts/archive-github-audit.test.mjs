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

function fakePages(endpoints) {
  return (endpoint) => {
    endpoints.push(endpoint);
    if (endpoint.includes('/actions/runs')) {
      return [{ total_count: 3, workflow_runs: [{ id: 1 }, { id: 2 }] }, { total_count: 3, workflow_runs: [{ id: 3 }] }];
    }
    if (endpoint.includes('/traffic/clones')) return [{ count: 4, uniques: 2, clones: [] }];
    if (endpoint.includes('/activity')) return [[{ id: 'a1' }], [{ id: 'a2' }]];
    return [[{ id: endpoint }]];
  };
}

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
      fetchPages: fakePages(endpoints),
    });

    assert.deepEqual(endpoints, [
      'repos/sorensencc-dotcom/sigil/activity?per_page=100&time_period=week',
      'repos/sorensencc-dotcom/sigil/traffic/clones?per=day',
      'repos/sorensencc-dotcom/sigil/keys?per_page=100',
      'repos/sorensencc-dotcom/sigil/hooks?per_page=100',
      'repos/sorensencc-dotcom/sigil/actions/runs?per_page=100&created=%3E%3D2026-12-27',
    ]);
    assert.equal(path.basename(result.targetPath), 'github-audit-2026-12-30.json');
    assert.deepEqual(result.pruned, ['github-audit-2026-10-01.json']);
    assert.deepEqual(result.counts, { activity: 2, keys: 1, hooks: 1, workflowRuns: 3 });
    assert.ok(fs.existsSync(path.join(tmpDir, 'github-audit-2026-12-20.json')));
    assert.ok(fs.existsSync(path.join(tmpDir, 'unrelated.json')));

    const saved = JSON.parse(fs.readFileSync(result.targetPath, 'utf8'));
    assert.equal(saved.schema, 'sigil.github-audit.v2');
    assert.equal(saved.repo, 'sorensencc-dotcom/sigil');
    assert.equal(saved.keepDays, 35);
    assert.equal(saved.workflowRunsSince, '2026-12-27');
    // Every page is kept, not just the first.
    assert.deepEqual(saved.activity, [{ id: 'a1' }, { id: 'a2' }]);
    assert.deepEqual(saved.workflowRuns, [{ id: 1 }, { id: 2 }, { id: 3 }]);
    assert.deepEqual(saved.clones, { count: 4, uniques: 2, clones: [] });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('archiveGithubAudit writes and prunes nothing when an endpoint fails', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-gh-audit-fail-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'github-audit-2026-10-01.json'), '{}');
    const pages = fakePages([]);
    assert.throws(() => archiveGithubAudit({
      outDir: tmpDir,
      now: new Date('2026-12-30T14:00:00.000Z'),
      fetchPages: (endpoint) => {
        if (endpoint.includes('/hooks')) throw new Error('HTTP 404: Not Found');
        return pages(endpoint);
      },
    }), /HTTP 404/);
    assert.deepEqual(fs.readdirSync(tmpDir), ['github-audit-2026-10-01.json']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('archiveGithubAudit refuses a runs page without workflow_runs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-gh-audit-shape-'));
  try {
    assert.throws(() => archiveGithubAudit({
      outDir: tmpDir,
      fetchPages: (endpoint) => (endpoint.includes('/actions/runs') ? [{ message: 'Bad' }] : [[]]),
    }), /Expected workflow_runs/);
    assert.deepEqual(fs.readdirSync(tmpDir), []);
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
