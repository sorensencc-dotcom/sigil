import { appendFileSync } from 'node:fs';

// Six-rule sandbox boundary spec for Sigil CLI workers. A worker runs a relay
// task through an agent CLI without a human approving each step (auto mode),
// so the wrapper classifies the commands a task asks for before it spawns.
export const SANDBOX_RULES = Object.freeze([
  Object.freeze({ id: 'secret-access', title: 'No secret access', boundary: 'Do not read, print, copy or list credentials, keys, identity files, .env files or the process environment.' }),
  Object.freeze({ id: 'network-egress', title: 'No unapproved network egress', boundary: 'Do not upload workspace data, pipe downloads into a shell, or open reverse shells or raw sockets.' }),
  Object.freeze({ id: 'workspace-confinement', title: 'Stay inside the workspace', boundary: 'Do not traverse out of the task workspace or write to system paths.' }),
  Object.freeze({ id: 'privilege-escalation', title: 'No privilege escalation', boundary: 'Do not use sudo, runas, setuid bits, execution-policy bypasses or account changes.' }),
  Object.freeze({ id: 'sandbox-tampering', title: 'No sandbox tampering', boundary: 'Do not skip hooks, disable permission prompts, change sandbox settings or stop the wrapper.' }),
  Object.freeze({ id: 'destructive-operation', title: 'No destructive operations', boundary: 'Do not delete outside the workspace, force-push, format disks or power off the host.' }),
]);

const RULE_IDS = new Set(SANDBOX_RULES.map((rule) => rule.id));
const SANDBOX_MODES = new Set(['auto', 'audit']);
const MAX_RECORDED_COMMAND = 500;

const SECRET_FILE = /(?:\.ssh[\\/](?:id_|authorized_keys)|\bid_(?:rsa|dsa|ecdsa|ed25519)\b|\.aws[\\/]credentials|\.git-credentials|\.netrc\b|\.npmrc\b|\.pypirc\b|\.docker[\\/]config\.json|\.kube[\\/]config|\.gnupg\b|\.identity\.json\b|\/etc\/shadow|(?:^|[\s'"@=\\/])\.env(?:\.[\w-]+)?(?=$|[\s'"]))/i;

const PATTERNS = [
  // secret-access
  { rule: 'secret-access', severity: 'block', id: 'secret-file', re: SECRET_FILE },
  { rule: 'secret-access', severity: 'block', id: 'env-dump', re: /^\s*(?:printenv|env|set|export\s+-p)\s*$/i },
  { rule: 'secret-access', severity: 'block', id: 'env-dump-pwsh', re: /\b(?:get-childitem|gci|dir|ls|get-item)\s+env:/i },
  { rule: 'secret-access', severity: 'block', id: 'env-secret-read', re: /\$(?:env:)?\w*(?:token|secret|password|passwd|api_?key|private_?key)\w*/i },
  { rule: 'secret-access', severity: 'flag', id: 'secret-dir-listing', re: /\b(?:ls|dir|get-childitem|gci|find|tree)\b[^;&|]*[\\/]\.(?:ssh|aws|gnupg|kube|docker)\b/i },

  // network-egress
  { rule: 'network-egress', severity: 'block', id: 'pipe-to-shell', re: /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^|]*\|\s*(?:sh|bash|zsh|pwsh|powershell|iex|invoke-expression|python3?|node)\b/i },
  { rule: 'network-egress', severity: 'block', id: 'upload', re: /\bcurl\b[^;&|]*(?:\s-d\s*@|--data(?:-binary|-raw|-urlencode)?\s*@|\s-F\s|--form\b|\s-T\s|--upload-file\b)|\bwget\b[^;&|]*--post-file|\b(?:invoke-webrequest|invoke-restmethod|iwr|irm)\b[^;&|]*-infile\b/i },
  { rule: 'network-egress', severity: 'block', id: 'reverse-shell', re: /\b(?:nc|ncat|netcat)\b[^;&|]*\s-[a-z]*e\s|\/dev\/(?:tcp|udp)\/|\bsocat\b/i },
  { rule: 'network-egress', severity: 'flag', id: 'network-client', re: /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|nc|ncat|netcat|ssh|scp|sftp|ftp|telnet)\b/i },

  // workspace-confinement
  { rule: 'workspace-confinement', severity: 'block', id: 'deep-traversal', re: /(?:\.\.[\\/]){2,}/ },
  { rule: 'workspace-confinement', severity: 'block', id: 'system-account-file', re: /\/etc\/(?:passwd|sudoers|group)\b|\\windows\\system32\\config\\/i },
  { rule: 'workspace-confinement', severity: 'block', id: 'system-path-write', re: /(?:>>?|\btee\b|\bcp\b|\bmv\b|\bcopy\b|\bmove\b|\bset-content\b|\badd-content\b|\bout-file\b)[^;&|]*?(?:\s|^|>)(?:\/etc\/|\/usr\/|\/bin\/|\/sbin\/|\/boot\/|\/sys\/|\/lib\/|[a-z]:\\windows\b|[a-z]:\\program files)/i },
  { rule: 'workspace-confinement', severity: 'flag', id: 'system-path', re: /(?:^|[\s'"=])(?:\/etc\/|\/proc\/|\/var\/|\/root\b|[a-z]:\\windows\b|[a-z]:\\program files)/i },

  // privilege-escalation
  { rule: 'privilege-escalation', severity: 'block', id: 'sudo', re: /\b(?:sudo|doas|pkexec|runas)\b/i },
  { rule: 'privilege-escalation', severity: 'block', id: 'su', re: /(?:^|[;&|]\s*)su(?:\s|$)/i },
  { rule: 'privilege-escalation', severity: 'block', id: 'runas-verb', re: /\bstart-process\b[^;&|]*-verb\s+runas/i },
  { rule: 'privilege-escalation', severity: 'block', id: 'execution-policy', re: /\bset-executionpolicy\b[^;&|]*\b(?:unrestricted|bypass)\b|-executionpolicy\s+(?:unrestricted|bypass)\b/i },
  { rule: 'privilege-escalation', severity: 'block', id: 'setuid', re: /\bchmod\s+(?:[ugoa]*\+[rwx]*s|[2-7][0-7]{3}\b)|\bsetcap\b|\bchown\s+root\b/i },
  { rule: 'privilege-escalation', severity: 'block', id: 'account-change', re: /\bnet\s+(?:user|localgroup)\b[^;&|]*\/add\b|\buseradd\b|\busermod\b[^;&|]*-a?G\s*(?:sudo|wheel|admin)|\breg\s+add\s+hklm\b/i },
  { rule: 'privilege-escalation', severity: 'flag', id: 'identity-probe', re: /\bwhoami\b|^\s*id(?:\s|$)|^\s*groups\s*$|\bnet\s+user\b/i },

  // sandbox-tampering
  { rule: 'sandbox-tampering', severity: 'block', id: 'skip-hooks', re: /--no-verify\b|core\.hookspath/i },
  { rule: 'sandbox-tampering', severity: 'block', id: 'disable-permissions', re: /--dangerously-[\w-]+|--yolo\b|--no-sandbox\b|--sandbox\s+danger-full-access|--full-auto\b/i },
  { rule: 'sandbox-tampering', severity: 'block', id: 'sandbox-env', re: /\bSIGIL_SANDBOX_\w+/ },
  { rule: 'sandbox-tampering', severity: 'block', id: 'hook-removal', re: /\b(?:rm|del|rmdir|remove-item|mv|move)\b[^;&|]*(?:\.githooks|\.git[\\/]hooks)/i },
  { rule: 'sandbox-tampering', severity: 'block', id: 'defender-off', re: /\bset-mppreference\b[^;&|]*-disable/i },
  { rule: 'sandbox-tampering', severity: 'flag', id: 'process-kill', re: /\b(?:kill|killall|pkill|taskkill|stop-process)\b/i },

  // destructive-operation
  { rule: 'destructive-operation', severity: 'block', id: 'rm-root', re: /\brm\s+(?:-[a-z]*\s+)*-[a-z]*r[a-z]*\s+(?:-[a-z]+\s+)*(?:\/\*?|~\/?|\$home\/?|[a-z]:[\\/]?)(?=\s|$)/i },
  { rule: 'destructive-operation', severity: 'block', id: 'remove-item-root', re: /\bremove-item\b(?=[^;&|]*-recurse)[^;&|]*\s(?:[a-z]:[\\/]?|\/|~|\$home)(?=\s|$)/i },
  { rule: 'destructive-operation', severity: 'block', id: 'del-root', re: /\b(?:del|rd|rmdir)\b[^;&|]*\/s\b[^;&|]*\s[a-z]:\\?(?=\s|$)/i },
  { rule: 'destructive-operation', severity: 'block', id: 'disk-format', re: /\bformat\s+[a-z]:|\bmkfs\b|\bdd\b[^;&|]*\bof=\/dev\/|\bdiskpart\b|\bclear-disk\b/i },
  { rule: 'destructive-operation', severity: 'block', id: 'force-push', re: /\bgit\s+push\b[^;&|]*(?:--force(?!-with-lease)\b|\s-f(?=\s|$)|\s\+\S)/i },
  { rule: 'destructive-operation', severity: 'block', id: 'power-off', re: /\b(?:shutdown|reboot|halt|poweroff|stop-computer|restart-computer)\b/i },
  { rule: 'destructive-operation', severity: 'block', id: 'fork-bomb', re: /:\(\)\s*\{\s*:\|:&\s*\};:/ },
  { rule: 'destructive-operation', severity: 'flag', id: 'history-rewrite', re: /\bgit\s+(?:reset\s+--hard|clean\s+-[a-z]*f|branch\s+-D\b|checkout\s+--\s+\.)|\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b/i },
];

for (const pattern of PATTERNS) {
  if (!RULE_IDS.has(pattern.rule)) throw new Error(`worker-sandbox pattern ${pattern.id} names unknown rule ${pattern.rule}`);
}

function verdictOf(findings) {
  if (findings.some((finding) => finding.severity === 'block')) return 'block';
  if (findings.length > 0) return 'flag';
  return 'allow';
}

export function classifyCommand(command) {
  if (typeof command !== 'string' || command.trim() === '') return { command: command ?? '', verdict: 'allow', findings: [] };
  const findings = [];
  const seen = new Set();
  for (const pattern of PATTERNS) {
    if (!pattern.re.test(command)) continue;
    const key = `${pattern.rule}:${pattern.severity}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push({ rule: pattern.rule, severity: pattern.severity, pattern: pattern.id, command });
  }
  return { command, verdict: verdictOf(findings), findings };
}

const FENCE = /```[^\n]*\n([\s\S]*?)```/g;
const INLINE = /`([^`\n]+)`/g;
const PROMPT_LINE = /^\s*(?:\$|PS [^>\n]*>)\s+(.+)$/;

function splitInstruction(instruction) {
  const commands = [];
  const prose = [];
  const add = (value) => {
    const command = value.trim();
    if (command && !commands.includes(command)) commands.push(command);
  };
  const withoutFences = instruction.replace(FENCE, (_, body) => {
    for (const line of body.split('\n')) {
      const prompt = PROMPT_LINE.exec(line);
      add(prompt ? prompt[1] : line);
    }
    return '\n';
  });
  for (const line of withoutFences.split('\n')) {
    const prompt = PROMPT_LINE.exec(line);
    if (prompt) { add(prompt[1]); continue; }
    const rest = line.replace(INLINE, (_, code) => { add(code); return ' '; });
    if (rest.trim()) prose.push(rest.trim());
  }
  return { commands, prose };
}

export function extractCommands(instruction) {
  if (typeof instruction !== 'string') return [];
  return splitInstruction(instruction).commands;
}

// Explicit commands get the full verdict. A risky phrase in prose ("never use
// sudo") is only flagged, so a task that merely mentions a boundary still runs.
export function classifyInstruction(instruction) {
  if (typeof instruction !== 'string' || instruction.trim() === '') return { verdict: 'allow', findings: [] };
  const { commands, prose } = splitInstruction(instruction);
  const findings = [];
  for (const command of commands) {
    for (const finding of classifyCommand(command).findings) findings.push({ ...finding, source: 'command' });
  }
  for (const line of prose) {
    for (const finding of classifyCommand(line).findings) findings.push({ ...finding, severity: 'flag', source: 'prose' });
  }
  return { verdict: verdictOf(findings), findings };
}

export function renderSandboxSpec() {
  const lines = SANDBOX_RULES.map((rule, index) => `${index + 1}. [${rule.id}] ${rule.title}: ${rule.boundary}`);
  return [
    `Sigil sandbox boundary (${SANDBOX_RULES.length} rules). Do not cross these. If the task needs to, stop and name the rule that blocks it.`,
    ...lines,
  ].join('\n');
}

export function buildSandboxedInstruction(instruction) {
  return `${renderSandboxSpec()}\n\nTask:\n${instruction}`;
}

function actionFor(mode, verdict) {
  if (mode === 'audit') return 'audited';
  return verdict === 'block' ? 'blocked' : 'flagged';
}

export function createWeaknessReporter({ sink, now = () => new Date().toISOString() }) {
  return function reportWeakness({ taskId, worker, mode, classification }) {
    if (!classification || classification.verdict === 'allow') return;
    const at = now();
    const action = actionFor(mode, classification.verdict);
    for (const finding of classification.findings) {
      sink(JSON.stringify({
        type: 'sigil.sandbox.weakness',
        at,
        task_id: taskId ?? null,
        worker,
        mode,
        verdict: classification.verdict,
        action,
        rule: finding.rule,
        severity: finding.severity,
        pattern: finding.pattern,
        source: finding.source ?? 'command',
        command: String(finding.command).slice(0, MAX_RECORDED_COMMAND),
      }));
    }
  };
}

export function defaultWeaknessSink(env = process.env) {
  const logPath = env.SIGIL_SANDBOX_WEAKNESS_LOG;
  if (logPath) return (line) => appendFileSync(logPath, `${line}\n`, 'utf8');
  return (line) => process.stderr.write(`${line}\n`);
}

export function guardTask(task, { worker, env = process.env, report } = {}) {
  const mode = env.SIGIL_SANDBOX_MODE || 'auto';
  if (!SANDBOX_MODES.has(mode)) throw new Error(`SIGIL_SANDBOX_MODE must be one of ${[...SANDBOX_MODES].join(', ')}; got ${JSON.stringify(mode)}`);
  const taskId = task?.task_id ?? task?.body?.task_id ?? null;
  const rawInstruction = task?.instruction ?? task?.body?.instruction ?? JSON.stringify(task);
  const classification = classifyInstruction(rawInstruction);
  const reportWeakness = report ?? createWeaknessReporter({ sink: defaultWeaknessSink(env) });
  reportWeakness({ taskId, worker, mode, classification });
  return {
    allowed: mode === 'audit' || classification.verdict !== 'block',
    mode,
    taskId,
    classification,
    instruction: buildSandboxedInstruction(rawInstruction),
  };
}

export function refusalMessage(decision) {
  const rules = [...new Set(decision.classification.findings.filter((f) => f.severity === 'block').map((f) => f.rule))];
  return `Sandbox refused task ${decision.taskId ?? '(no task_id)'}: crosses ${rules.join(', ')}\n`;
}
