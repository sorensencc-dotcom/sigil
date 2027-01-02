/** TRM contract: sandbox GitHub token scoping and external audit retention. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentEnv } from '../sigil/bridges/v1/cli-runner.mjs';
import { envPrefixesFor } from '../sigil/bridges/v1/cli-registry.mjs';
import { parseArgs, validateKeepDays } from '../sigil/scripts/archive-github-audit.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

test('TRM contract: ephemeral agents receive only scoped provider credentials', () => {
  const source = {
    PATH: 'runtime', ANTHROPIC_API_KEY: 'provider', CLAUDE_CODE_OAUTH_TOKEN: 'provider',
    CODEX_API_KEY: 'provider', OPENAI_API_KEY: 'provider',
    GITHUB_TOKEN: 'long-lived-or-broad', GH_TOKEN: 'long-lived-or-broad',
    SIGIL_RELAY_TOKEN: 'relay', AWS_SECRET_ACCESS_KEY: 'cloud',
  };
  assert.deepEqual(agentEnv(source, { extraPrefixes: envPrefixesFor('claude') }), {
    PATH: 'runtime', ANTHROPIC_API_KEY: 'provider', CLAUDE_CODE_OAUTH_TOKEN: 'provider',
  });
  assert.deepEqual(agentEnv(source, { extraPrefixes: envPrefixesFor('codex') }), {
    PATH: 'runtime', CODEX_API_KEY: 'provider', OPENAI_API_KEY: 'provider',
  });
  assert.deepEqual(agentEnv(source, { extraPrefixes: envPrefixesFor('copilot') }), { PATH: 'runtime' });

  const runner = read('sigil/bridges/v1/cli-runner.mjs');
  assert.match(runner, /ENV_ALLOWLIST/);
  assert.doesNotMatch(runner, /GITHUB_TOKEN/);
  assert.doesNotMatch(runner, /GH_TOKEN/);
  assert.doesNotMatch(runner, /SIGIL_RELAY_TOKEN/);

  const workflows = ['.github/workflows/ci.yml', '.github/workflows/release.yml', '.github/workflows/wiki-sync.yml'];
  assert.match(read('.github/workflows/ci.yml'), /permissions:\s*\n\s+contents:\s+read/);
  assert.match(read('.github/workflows/release.yml'), /permissions:\s*\n\s+contents:\s+read/);
  assert.match(read('.github/workflows/wiki-sync.yml'), /permissions:\s*\n\s+contents:\s+write/);
  for (const workflow of workflows) assert.doesNotMatch(read(workflow), /ghp_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+/);
});

test('TRM contract: external snapshots retain clone and push evidence beyond 30 days', () => {
  assert.equal(validateKeepDays(31), 31);
  assert.equal(parseArgs(['--out-dir', 'archive'], {}).keepDays, 35);
  const archiver = read('sigil/scripts/archive-github-audit.mjs');
  assert.match(archiver, /MIN_KEEP_DAYS = 31/);
  assert.match(archiver, /activity\?per_page=100&time_period=week/);
  assert.match(archiver, /traffic\/clones\?per=day/);
  assert.match(archiver, /keepDays/);
  const playbook = read('docs/sandbox-token-and-audit-playbook.md');
  assert.match(playbook, />30 days/);
  assert.match(playbook, /35-day/);
  assert.match(playbook, /git\.clone|clone counts/i);
  assert.match(playbook, /git\.push|pushes/i);
  assert.match(playbook, /off-host/i);
});

test('TRM contract: sandbox breach playbook preserves evidence and rotates credentials', () => {
  const playbook = read('docs/sandbox-token-and-audit-playbook.md').toLowerCase();
  for (const phrase of ['preserve evidence first', 'revoke exposed credentials', 'issue fresh, minimum-scope credentials', 'rotate them', 'unauthorized access']) {
    assert.ok(playbook.includes(phrase), phrase);
  }
});
