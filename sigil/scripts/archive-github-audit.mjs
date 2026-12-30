import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFileAtomicSync } from '../relay/v1/atomic-write.mjs';

const DEFAULT_REPO = 'sorensencc-dotcom/sigil';
const DEFAULT_KEEP_DAYS = 35;
const MIN_KEEP_DAYS = 31;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SNAPSHOT_FILE_RE = /^github-audit-(\d{4}-\d{2}-\d{2})\.json$/;

/** Validate an owner/repo slug. */
export function validateRepo(repo) {
  if (typeof repo !== 'string' || !REPO_RE.test(repo)) {
    throw new Error(`Invalid repository slug: ${JSON.stringify(repo)} (expected owner/repo)`);
  }
  return repo;
}

/** Validate retention days (must exceed 30 days). */
export function validateKeepDays(days) {
  const n = Number(days);
  if (!Number.isInteger(n) || n < MIN_KEEP_DAYS) {
    throw new Error(`keepDays must be an integer >= ${MIN_KEEP_DAYS} (>30d retention); got ${JSON.stringify(days)}`);
  }
  return n;
}

/** Parse CLI flags for archive-github-audit. */
export function parseArgs(argv, env = process.env) {
  let repo = env.SIGIL_GITHUB_REPO || DEFAULT_REPO;
  let outDir = env.SIGIL_GITHUB_AUDIT_DIR || '';
  let keepDays = env.SIGIL_GITHUB_AUDIT_KEEP_DAYS ? Number(env.SIGIL_GITHUB_AUDIT_KEEP_DAYS) : DEFAULT_KEEP_DAYS;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo' && i + 1 < argv.length) {
      repo = argv[++i];
    } else if (arg === '--out-dir' && i + 1 < argv.length) {
      outDir = argv[++i];
    } else if (arg === '--keep-days' && i + 1 < argv.length) {
      keepDays = Number(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      return { help: true };
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  if (!outDir) {
    throw new Error('Missing output directory: pass --out-dir <path> or set SIGIL_GITHUB_AUDIT_DIR');
  }
  return {
    help: false,
    repo: validateRepo(repo),
    outDir,
    keepDays: validateKeepDays(keepDays),
  };
}

function defaultFetchJson(endpoint) {
  const stdout = execFileSync('gh', ['api', endpoint], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return JSON.parse(stdout);
}

/** Remove snapshot files older than keepDays relative to now. */
export function pruneOldSnapshots(outDir, keepDays, now = new Date()) {
  const cutoffMs = now.getTime() - keepDays * 24 * 60 * 60 * 1000;
  const removed = [];
  for (const name of fs.readdirSync(outDir)) {
    const match = SNAPSHOT_FILE_RE.exec(name);
    if (!match) continue;
    const fileDateMs = Date.parse(`${match[1]}T00:00:00.000Z`);
    if (Number.isFinite(fileDateMs) && fileDateMs < cutoffMs) {
      fs.unlinkSync(path.join(outDir, name));
      removed.push(name);
    }
  }
  return removed;
}

/**
 * Snapshot GitHub repo activity, deploy keys, webhooks, and recent workflow runs
 * to outDir/github-audit-YYYY-MM-DD.json and prune snapshots older than keepDays.
 */
export function archiveGithubAudit(options) {
  const repo = validateRepo(options.repo ?? DEFAULT_REPO);
  const keepDays = validateKeepDays(options.keepDays ?? DEFAULT_KEEP_DAYS);
  const outDir = options.outDir;
  if (!outDir) throw new Error('outDir is required');

  const now = options.now instanceof Date ? options.now : new Date();
  const fetchJson = options.fetchJson ?? defaultFetchJson;

  const activity = fetchJson(`repos/${repo}/activity?per_page=100`);
  const keys = fetchJson(`repos/${repo}/keys`);
  const hooks = fetchJson(`repos/${repo}/hooks`);
  const runsPayload = fetchJson(`repos/${repo}/actions/runs?per_page=30`);

  const dateStamp = now.toISOString().slice(0, 10);
  const targetPath = path.join(outDir, `github-audit-${dateStamp}.json`);

  const snapshot = {
    schema: 'sigil.github-audit.v1',
    capturedAt: now.toISOString(),
    repo,
    keepDays,
    activity,
    keys,
    hooks,
    workflowRuns: Array.isArray(runsPayload?.workflow_runs) ? runsPayload.workflow_runs : runsPayload,
  };

  writeFileAtomicSync(targetPath, `${JSON.stringify(snapshot, null, 2)}\n`);

  const pruned = pruneOldSnapshots(outDir, keepDays, now);
  return { targetPath, pruned, counts: { activity: activity.length, keys: keys.length, hooks: hooks.length } };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      'Usage: node sigil/scripts/archive-github-audit.mjs --out-dir <path> [--repo owner/repo] [--keep-days 35]\n',
    );
    return;
  }
  const result = archiveGithubAudit(args);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
