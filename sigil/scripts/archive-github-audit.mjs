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
// Each daily snapshot overlaps the ones before it, so a missed day loses nothing:
// activity covers the last week (GitHub's time_period=week) and workflow runs
// the last RUN_LOOKBACK_DAYS days. Clone counts come from GitHub's 14-day traffic window.
const RUN_LOOKBACK_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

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

// Paginated output for a week of activity and a few days of CI runs can pass
// execFileSync's 1 MB default and end the run with ENOBUFS.
const GH_MAX_BUFFER = 256 * 1024 * 1024;

/**
 * Fetch every page of a GitHub API endpoint with `gh api --paginate --slurp`
 * (gh 2.48 or later), which follows the Link header, so cursor-paged endpoints
 * such as /activity work too. Returns the array of page bodies.
 */
function defaultFetchPages(endpoint) {
  const stdout = execFileSync('gh', ['api', '--paginate', '--slurp', endpoint], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: GH_MAX_BUFFER,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const pages = JSON.parse(stdout);
  if (!Array.isArray(pages)) throw new Error(`gh api --slurp returned a non-array for ${endpoint}`);
  return pages;
}

function flattenArrayPages(pages, endpoint) {
  return pages.flatMap((page) => {
    if (!Array.isArray(page)) throw new Error(`Expected an array page from ${endpoint}`);
    return page;
  });
}

function flattenRunPages(pages, endpoint) {
  return pages.flatMap((page) => {
    if (!Array.isArray(page?.workflow_runs)) throw new Error(`Expected workflow_runs from ${endpoint}`);
    return page.workflow_runs;
  });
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
 * Snapshot GitHub repo activity (pushes and branch changes for the last week),
 * clone counts for the last 14 days, deploy keys, webhooks, and workflow runs
 * from the last RUN_LOOKBACK_DAYS days to outDir/github-audit-YYYY-MM-DD.json,
 * then prune snapshots older than keepDays. Every endpoint is read in full
 * before anything is written, and pruning runs only after the new snapshot is
 * on disk. Webhooks and deploy keys need an admin token; clone traffic needs
 * push access.
 */
export function archiveGithubAudit(options) {
  const repo = validateRepo(options.repo ?? DEFAULT_REPO);
  const keepDays = validateKeepDays(options.keepDays ?? DEFAULT_KEEP_DAYS);
  const outDir = options.outDir;
  if (!outDir) throw new Error('outDir is required');

  const now = options.now instanceof Date ? options.now : new Date();
  const fetchPages = options.fetchPages ?? defaultFetchPages;
  const runsSince = new Date(now.getTime() - RUN_LOOKBACK_DAYS * DAY_MS).toISOString().slice(0, 10);

  const endpoints = {
    activity: `repos/${repo}/activity?per_page=100&time_period=week`,
    clones: `repos/${repo}/traffic/clones?per=day`,
    keys: `repos/${repo}/keys?per_page=100`,
    hooks: `repos/${repo}/hooks?per_page=100`,
    runs: `repos/${repo}/actions/runs?per_page=100&created=${encodeURIComponent(`>=${runsSince}`)}`,
  };

  const activity = flattenArrayPages(fetchPages(endpoints.activity), endpoints.activity);
  const clonePages = fetchPages(endpoints.clones);
  const clones = clonePages.length === 1 ? clonePages[0] : clonePages;
  const keys = flattenArrayPages(fetchPages(endpoints.keys), endpoints.keys);
  const hooks = flattenArrayPages(fetchPages(endpoints.hooks), endpoints.hooks);
  const workflowRuns = flattenRunPages(fetchPages(endpoints.runs), endpoints.runs);

  const dateStamp = now.toISOString().slice(0, 10);
  const targetPath = path.join(outDir, `github-audit-${dateStamp}.json`);

  const snapshot = {
    schema: 'sigil.github-audit.v2',
    capturedAt: now.toISOString(),
    repo,
    keepDays,
    workflowRunsSince: runsSince,
    activity,
    clones,
    keys,
    hooks,
    workflowRuns,
  };

  writeFileAtomicSync(targetPath, `${JSON.stringify(snapshot, null, 2)}\n`);

  const pruned = pruneOldSnapshots(outDir, keepDays, now);
  return {
    targetPath,
    pruned,
    counts: { activity: activity.length, keys: keys.length, hooks: hooks.length, workflowRuns: workflowRuns.length },
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      'Usage: node sigil/scripts/archive-github-audit.mjs --out-dir <path> [--repo owner/repo] [--keep-days 35]\n' +
        'Needs gh 2.48 or later, signed in with admin access to the repository.\n',
    );
    return;
  }
  const result = archiveGithubAudit(args);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
