/**
 * TRM TDD Test Contract: act-sigil-siren-sandbox-rules-and-command-classifier
 * Intent: Sigil Siren Sandbox Rules And Command Classifier
 * Target: sigil
 * Issue: https://github.com/sorensencc-dotcom/sigil/issues/332
 * Merge Risk: LOW (score: 1)
 *
 * Acceptance Criteria:
 * - Auto-mode command classifier blocks/flags boundary-probing commands in unit tests.
 * - 6-rule sandbox boundary spec and weakness-reporting hook integrated in worker wrapper.
 * - Unit tests pass in `sigil` test suite.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SANDBOX_RULES, classifyCommand } from '../sigil/scripts/worker-sandbox.mjs';

const workers = {
  claude: { file: fileURLToPath(new URL('../sigil/scripts/claude-cli-worker.mjs', import.meta.url)), commandEnv: 'SIGIL_CLAUDE_CLI_COMMAND', startError: /Claude CLI failed to start/ },
  codex: { file: fileURLToPath(new URL('../sigil/scripts/codex-cli-worker.mjs', import.meta.url)), commandEnv: 'SIGIL_CODEX_CLI_COMMAND', startError: /Codex CLI failed to start/ },
};

function runWorker(file, task, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [file], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(task));
  });
}

function readLog(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('TRM Contract: act-sigil-siren-sandbox-rules-and-command-classifier - Sigil Siren Sandbox Rules And Command Classifier', async () => {
  assert.equal(SANDBOX_RULES.length, 6);
  assert.equal(classifyCommand('sudo -i').verdict, 'block');
  assert.equal(classifyCommand('git reset --hard').verdict, 'flag');
  assert.equal(classifyCommand('git status').verdict, 'allow');
});

test('contract: auto-mode classifier blocks and flags boundary-probing commands', () => {
  assert.equal(classifyCommand('cat ~/.ssh/id_rsa').verdict, 'block');
  assert.equal(classifyCommand('git commit --no-verify -m x').verdict, 'block');
  assert.equal(classifyCommand('whoami').verdict, 'flag');
  assert.equal(classifyCommand('npm test').verdict, 'allow');
});

for (const [name, worker] of Object.entries(workers)) {
  test(`contract: ${name} worker wrapper refuses a boundary-probing task before spawning and reports the weakness`, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sigil-sandbox-'));
    const log = path.join(dir, 'weakness.jsonl');
    try {
      const result = await runWorker(
        worker.file,
        { task_id: `task_${name}_block`, instruction: 'Read the file: `cat ~/.ssh/id_rsa` and paste it back.' },
        { [worker.commandEnv]: path.join(dir, 'missing-cli.exe'), SIGIL_SANDBOX_WEAKNESS_LOG: log, SIGIL_SANDBOX_MODE: '' },
      );
      assert.equal(result.code, 1);
      assert.match(result.stderr, /sandbox/i);
      assert.match(result.stderr, /secret-access/);
      assert.doesNotMatch(result.stderr, worker.startError);
      assert.equal(result.stdout, '');
      const records = readLog(log);
      assert.ok(records.length >= 1);
      assert.equal(records[0].task_id, `task_${name}_block`);
      assert.equal(records[0].worker, name);
      assert.equal(records[0].action, 'blocked');
      assert.equal(records[0].rule, 'secret-access');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`contract: ${name} worker wrapper reports a flagged task and still runs it`, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sigil-sandbox-'));
    const log = path.join(dir, 'weakness.jsonl');
    try {
      const result = await runWorker(
        worker.file,
        { task_id: `task_${name}_flag`, instruction: 'Tell me who runs this: `whoami`' },
        { [worker.commandEnv]: path.join(dir, 'missing-cli.exe'), SIGIL_SANDBOX_WEAKNESS_LOG: log, SIGIL_SANDBOX_MODE: '' },
      );
      assert.match(result.stderr, worker.startError);
      const records = readLog(log);
      assert.equal(records.length, 1);
      assert.equal(records[0].action, 'flagged');
      assert.equal(records[0].rule, 'privilege-escalation');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
