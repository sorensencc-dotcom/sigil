import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export const MAX_AUTOMATED_PR_LINES = 500;
export const REQUIRED_READ_ONLY_COMMANDS = Object.freeze([
  'npm run audit:jcs',
  'npm test',
]);

export function isAutomatedPullRequest({ eventName, pullRequest } = {}) {
  if (eventName !== 'pull_request' || !pullRequest) return false;
  const actorType = pullRequest.user?.type;
  const labels = (pullRequest.labels ?? []).map((label) => String(label.name ?? label));
  return actorType === 'Bot' || labels.some((label) => /^(agent|autonomous|automated)(?:[- ]|$)/i.test(label));
}

export function changedLinesFromNumstat(numstat) {
  return numstat.split(/\r?\n/).reduce((total, line) => {
    const [additions, deletions] = line.trim().split(/\s+/);
    if (!/^\d+$/.test(additions) || !/^\d+$/.test(deletions)) return total;
    return total + Number(additions) + Number(deletions);
  }, 0);
}

export function changedLinesSince(baseSha, { git = execFileSync } = {}) {
  if (!baseSha || /^0+$/.test(baseSha)) {
    throw new Error('A pull-request base SHA is required to measure changed lines');
  }
  const output = git('git', ['diff', '--numstat', `${baseSha}...HEAD`], { encoding: 'utf8' });
  return changedLinesFromNumstat(output);
}

export function assertAutomatedPrSize({ automated, changedLines, maxLines = MAX_AUTOMATED_PR_LINES } = {}) {
  if (!automated) return { allowed: true, changedLines, splitRequired: false };
  if (!Number.isInteger(changedLines) || changedLines < 0) {
    throw new Error('Changed-line count must be a non-negative integer');
  }
  const splitRequired = changedLines > maxLines;
  if (splitRequired) {
    throw new Error(`AUTOMATED_PR_TOO_LARGE: ${changedLines} changed lines exceeds ${maxLines}; split the PR before merge review`);
  }
  return { allowed: true, changedLines, splitRequired: false };
}

export function assertReadOnlyCommands(commands) {
  const actual = Array.isArray(commands) ? commands : [];
  for (const required of REQUIRED_READ_ONLY_COMMANDS) {
    if (!actual.includes(required)) {
      throw new Error(`AUTONOMOUS_PR_READ_ONLY_GATE_MISSING: ${required}`);
    }
  }
  return true;
}

export function assertPassingGates(results, { required = ['secret-scan', 'test-linux', 'test-windows'] } = {}) {
  const statusOf = (result) => typeof result === 'string' ? result : result?.result;
  const missingRequired = required.filter((name) => statusOf(results?.[name]) !== 'success');
  const failed = Object.entries(results ?? {}).filter(([name, result]) => {
    const status = statusOf(result);
    return !required.includes(name) && !['success', 'skipped'].includes(status);
  });
  if (missingRequired.length || failed.length) {
    const details = [
      ...missingRequired.map((name) => `${name}=${statusOf(results?.[name]) ?? 'missing'}`),
      ...failed.map(([name, result]) => `${name}=${statusOf(result)}`),
    ];
    throw new Error(`AUTONOMOUS_PR_CI_GATE_FAILED: ${details.join(', ')}`);
  }
  return true;
}

function loadEvent(path = process.env.GITHUB_EVENT_PATH) {
  if (!path) return {};
  return JSON.parse(readFileSync(path, 'utf8'));
}

if (process.argv[1] && new URL(import.meta.url).pathname.endsWith(process.argv[1].replaceAll('\\\\', '/'))) {
  const event = loadEvent();
  const pullRequest = event.pull_request;
  const automated = isAutomatedPullRequest({
    eventName: process.env.GITHUB_EVENT_NAME,
    pullRequest,
  });
  const changedLines = changedLinesSince(process.env.GITHUB_BASE_SHA || pullRequest?.base?.sha);
  assertAutomatedPrSize({ automated, changedLines });
  assertReadOnlyCommands((process.env.AUTONOMOUS_PR_READ_ONLY_COMMANDS ?? '').split(',').filter(Boolean));
  const results = JSON.parse(process.env.AUTONOMOUS_PR_GATE_RESULTS || '{}');
  assertPassingGates(results);
  console.log(`Autonomous PR policy passed: automated=${automated}, changedLines=${changedLines}, max=${MAX_AUTOMATED_PR_LINES}`);
}
