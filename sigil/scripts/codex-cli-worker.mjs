import { spawn } from 'node:child_process';
import { guardTask, refusalMessage } from './worker-sandbox.mjs';

const command = process.env.SIGIL_CODEX_CLI_COMMAND ?? 'codex';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  let task;
  try { task = JSON.parse(input); } catch (error) { process.stderr.write(`Invalid task JSON: ${error.message}\n`); process.exit(1); }
  const taskId = task.task_id ?? task.body?.task_id;
  if (!taskId) { process.stderr.write('Task JSON is missing required task_id\n'); process.exit(1); }
  let decision;
  try { decision = guardTask(task, { worker: 'codex' }); } catch (error) { process.stderr.write(`Sandbox setup failed: ${error.message}\n`); process.exit(1); }
  if (!decision.allowed) { process.stderr.write(refusalMessage(decision)); process.exit(1); }
  const child = spawn(command, ['exec', '--ephemeral', '--skip-git-repo-check', decision.instruction], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('error', (error) => { process.stderr.write(`Codex CLI failed to start: ${error.message}\n`); process.exit(1); });
  child.on('close', (code) => {
    if (code !== 0) { process.stderr.write(stderr || `Codex CLI exited with ${code}\n`); process.exit(1); return; }
    process.stdout.write(JSON.stringify({ task_id: taskId, status: 'completed', processing: 'codex_cli_subscription_or_login', summary: stdout.trim() }));
  });
});
