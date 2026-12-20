// Issue #435: the backup and health-check tasks always run as the current user
// with S4U and Highest, never as SYSTEM.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(here, 'register-backup-tasks.ps1');
const repoRoot = path.resolve(here, '..', '..');
const src = fs.readFileSync(scriptPath, 'utf8');

test('register-backup-tasks.ps1 registers S4U + Highest as the current user and refuses SYSTEM', () => {
  const principals = [...src.matchAll(/New-ScheduledTaskPrincipal[^\n]*/g)].map((m) => m[0]);
  assert.deepEqual(principals, ['New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Highest']);
  assert.match(src, /\$user = "\$env:USERDOMAIN\\\$env:USERNAME"/);
  assert.match(src, /\.IsSystem\)\s*\{\s*throw 'refusing to register Sigil tasks as SYSTEM/);
  assert.doesNotMatch(src, /-UserId\s+['"]?(SYSTEM|NT AUTHORITY)/i);
  assert.doesNotMatch(src, /-LogonType\s+(ServiceAccount|Interactive|Password)/);
  // Register-ScheduledTask errors are non-terminating unless asked (see .trail learnings).
  for (const line of src.split('\n').filter((l) => /^\s*(Register|Unregister)-ScheduledTask /.test(l))) {
    assert.match(line, /-ErrorAction Stop/, line.trim());
  }
  // Windows PowerShell 5.1 leaves the script root empty inside param() defaults.
  const paramBlock = src.match(/param\([\s\S]*?\n\)/)[0];
  assert.doesNotMatch(paramBlock, /\$PSScriptRoot|\$MyInvocation/);
});

test('register-backup-tasks.ps1 -WhatIf plans three S4U Highest tasks without registering them', { skip: process.platform !== 'win32' }, () => {
  const config = path.join(repoRoot, 'docs', 'examples', 'service.example.json');
  const res = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-ServiceConfig', config, '-NodePath', process.execPath, '-TaskPath', '\\SigilTest\\', '-WhatIf'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const tasks = JSON.parse(res.stdout.slice(res.stdout.indexOf('[')));
  assert.deepEqual(tasks.map((t) => t.Task), ['\\SigilTest\\Backup', '\\SigilTest\\BackupDrill', '\\SigilTest\\HealthCheck']);
  for (const task of tasks) {
    assert.equal(task.LogonType, 'S4U');
    assert.equal(task.RunLevel, 'Highest');
    assert.doesNotMatch(task.User, /SYSTEM/i);
  }
  assert.match(tasks[0].Arguments, /backup create --service-config "/);
  assert.match(tasks[2].Arguments, /health check --service-config "/);
});
