// Issue #433: the ops room tasks always run as the current user with S4U and
// Highest, never as SYSTEM, and carry absolute, correctly quoted paths.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(here, 'register-ops-room-tasks.ps1');
const repoRoot = path.resolve(here, '..', '..');
const src = fs.readFileSync(scriptPath, 'utf8');
const windowsOnly = { skip: process.platform !== 'win32' };

function runScript(args, cwd) {
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args], { encoding: 'utf8', cwd });
}

function tmpDir(t) {
  // realpath: the runner's temp folder can be an 8.3 short path, which PowerShell expands.
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sigil ops-tasks-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'reporter.identity.json'), '{}');
  fs.writeFileSync(path.join(dir, 'service.json'), '{}');
  return dir;
}

test('register-ops-room-tasks.ps1 registers S4U + Highest as the current user and refuses SYSTEM', () => {
  const principals = [...src.matchAll(/New-ScheduledTaskPrincipal[^\r\n]*/g)].map((m) => m[0]);
  assert.deepEqual(principals, ['New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Highest']);
  assert.match(src, /\$user = "\$env:USERDOMAIN\\\$env:USERNAME"/);
  assert.match(src, /\.IsSystem\)\s*\{\s*throw 'refusing to register Sigil tasks as SYSTEM/);
  // Register-ScheduledTask errors are non-terminating unless asked (see .trail learnings).
  const calls = src.split('\n').filter((l) => /^\s*(Register|Unregister)-ScheduledTask /.test(l));
  assert.equal(calls.length, 2);
  for (const line of calls) assert.match(line, /-ErrorAction Stop/, line.trim());
  // Windows PowerShell 5.1 leaves the script root empty inside param() defaults,
  // and reads a file without a BOM as ANSI.
  const paramBlock = src.match(/param\([\s\S]*?\n\)/)[0];
  assert.doesNotMatch(paramBlock, /\$PSScriptRoot|\$MyInvocation/);
  assert.match(src, /^[\x00-\x7F]*$/);
});

test('register-ops-room-tasks.ps1 -WhatIf plans all three tasks with absolute, quoted paths', windowsOnly, (t) => {
  const dir = tmpDir(t);
  // Relative paths and a trailing backslash on the folder, as an operator would type them.
  const res = runScript([
    '-Room', 'room_test_1', '-Identity', 'reporter.identity.json', '-ServiceConfig', 'service.json',
    '-ArchiveDir', '.\\archive\\', '-ReportPath', 'report.json', '-StatePath', 'state.json',
    '-NodePath', process.execPath, '-TaskPath', '\\SigilTest\\', '-WhatIf',
  ], dir);
  assert.equal(res.status, 0, res.stderr);
  const [report, archive, metrics, ...rest] = JSON.parse(res.stdout.slice(res.stdout.indexOf('[')));
  assert.deepEqual(rest, []);
  for (const task of [report, archive, metrics]) {
    assert.equal(task.LogonType, 'S4U');
    assert.equal(task.RunLevel, 'Highest');
    assert.doesNotMatch(task.User, /SYSTEM/i);
    assert.equal(task.WorkingDirectory, repoRoot);
  }
  const cli = path.join(repoRoot, 'bin', 'sigil.mjs');
  assert.equal(report.Task, '\\SigilTest\\OpsReport');
  // No zone suffix: 07:15 on the local clock all year.
  assert.match(report.StartAt, /^\d{4}-\d\d-\d\dT07:15:00$/);
  assert.match(archive.StartAt, /^\d{4}-\d\d-\d\dT05:00:00$/);
  assert.equal(report.Arguments, `"${cli}" room report --identity "${dir}\\reporter.identity.json" --relay-url "http://127.0.0.1:8791" --room room_test_1 --from-report "${dir}\\report.json" --state "${dir}\\state.json"`);
  assert.equal(archive.Task, '\\SigilTest\\OpsArchive');
  assert.equal(archive.Arguments, `"${cli}" room archive --room room_test_1 --out-dir "${dir}\\archive\\\\" --service-config "${dir}\\service.json"`);
  assert.equal(metrics.Task, '\\SigilTest\\OpsMetrics');
  assert.match(metrics.StartAt, /^\d{4}-\d\d-\d\dT07:30:00$/);
  assert.equal(metrics.Arguments, `"${cli}" ops metrics --room room_test_1 --out-dir "${path.join(repoRoot, '.sigil', 'ops-metrics')}" --service-config "${dir}\\service.json"`);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['reporter.identity.json', 'service.json']);
});

test('register-ops-room-tasks.ps1 defaults to the daily fleet report and a state file in the checkout', windowsOnly, (t) => {
  const dir = tmpDir(t);
  const res = runScript(['-Room', 'room_test_1', '-Identity', 'reporter.identity.json', '-ServiceConfig', 'service.json', '-ArchiveDir', 'archive', '-NodePath', process.execPath, '-TaskPath', '\\SigilTest\\', '-WhatIf'], dir);
  assert.equal(res.status, 0, res.stderr);
  const [report] = JSON.parse(res.stdout.slice(res.stdout.indexOf('[')));
  assert.ok(report.Arguments.endsWith(`--from-report "C:\\dev\\_status-feed\\ironbots_daily_report.json" --state "${path.join(repoRoot, '.sigil', 'ops-report-state-room_test_1.json')}"`), report.Arguments);
});

test('register-ops-room-tasks.ps1 rejects a room name, and -Unregister needs no room', windowsOnly, (t) => {
  const dir = tmpDir(t);
  const named = runScript(['-Room', 'Ops room', '-Identity', 'reporter.identity.json', '-ServiceConfig', 'service.json', '-ArchiveDir', 'archive', '-WhatIf'], dir);
  assert.notEqual(named.status, 0);
  assert.match(named.stderr, /'Room'/);
  const unregister = runScript(['-Unregister', '-TaskPath', '\\SigilTest\\', '-WhatIf'], dir);
  assert.equal(unregister.status, 0, unregister.stderr);
});
