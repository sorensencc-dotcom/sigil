import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { selectChangedTests } from './ci-changed-tests.mjs';

function makeFixtureRepo(t, files) {
  const root = mkdtempSync(path.join(tmpdir(), 'ci-changed-tests-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return root;
}

test('fails closed to full suite on null, empty, or oversized diff', (t) => {
  const root = makeFixtureRepo(t, {});
  assert.deepEqual(selectChangedTests(null, { rootDir: root }), {
    full: true, reason: 'unknown-diff', tests: null,
  });
  assert.deepEqual(selectChangedTests([], { rootDir: root }), {
    full: true, reason: 'empty-diff', tests: null,
  });
  const many = Array.from({ length: 26 }, (_, i) => `sigil/cli/f${i}.mjs`);
  assert.deepEqual(selectChangedTests(many, { rootDir: root }), {
    full: true, reason: 'too-many-files', tests: null,
  });
});

test('falls back to full suite when package.json, contracts, migrations, or shared helpers change', (t) => {
  const root = makeFixtureRepo(t, {});
  for (const [file, reason] of [
    ['package.json', 'package-manifest'],
    ['sigil/contracts/v1/schema.json', 'contracts'],
    ['sigil/migrations/0042_test.sql', 'migrations'],
    ['sigil/relay/v1/fixtures/mock-oidc-keys.json', 'shared-test-helper'],
    ['tests/helpers/shared-test-helper.mjs', 'shared-test-helper'],
    ['sigil/scripts/test-quiet.mjs', 'test-runner'],
    ['.github/workflows/ci.yml', 'ci-workflow'],
  ]) {
    assert.deepEqual(selectChangedTests([file], { rootDir: root }), {
      full: true, reason, tests: null,
    }, file);
  }
});

test('maps changed source file to owning test and transitive reverse-import test consumers', (t) => {
  const root = makeFixtureRepo(t, {
    'sigil/relay/v1/leaf.mjs': 'export const x = 1;\n',
    'sigil/relay/v1/leaf.test.mjs': "import { x } from './leaf.mjs';\n",
    'sigil/relay/v1/leaf.extra.test.mjs': '// owning sub-test\n',
    'sigil/relay/v1/mid.mjs': "import { x } from './leaf.mjs';\nexport const y = x + 1;\n",
    'sigil/cli/cmd.mjs': "import { y } from '../relay/v1/mid.mjs';\nexport const z = y;\n",
    'tests/cmd-integration.test.mjs': "import { z } from '../sigil/cli/cmd.mjs';\n",
    'sigil/cli/unrelated.test.mjs': 'export const ok = true;\n',
  });

  const res = selectChangedTests(['sigil/relay/v1/leaf.mjs'], { rootDir: root });
  assert.equal(res.full, false);
  assert.deepEqual(res.tests, [
    'sigil/relay/v1/leaf.extra.test.mjs',
    'sigil/relay/v1/leaf.test.mjs',
    'tests/cmd-integration.test.mjs',
  ]);
});

test('returns empty selective test list for docs-only or web-only changes', (t) => {
  const root = makeFixtureRepo(t, {});
  assert.deepEqual(selectChangedTests(['README.md', 'docs/guide.md', 'packages/sigil-rooms-web/src/App.tsx'], { rootDir: root }), {
    full: false, reason: 'no-core-js-changes', tests: [],
  });
});

test('falls back to full suite if selected tests exceed maxSelectedTests', (t) => {
  const files = { 'sigil/relay/v1/hub.mjs': 'export const h = 1;\n' };
  for (let i = 0; i < 5; i++) {
    files[`tests/consumer-${i}.test.mjs`] = "import { h } from '../sigil/relay/v1/hub.mjs';\n";
  }
  const root = makeFixtureRepo(t, files);
  assert.deepEqual(selectChangedTests(['sigil/relay/v1/hub.mjs'], { rootDir: root, maxSelectedTests: 3 }), {
    full: true, reason: 'too-many-selected-tests', tests: null,
  });
});
