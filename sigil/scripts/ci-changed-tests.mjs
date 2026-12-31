import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { stdin } from 'node:process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { changedFilesSince } from './ci-changes.mjs';
import { isDocsOnlyFile } from './prepush-is-docs-only.mjs';

export const DEFAULT_MAX_CHANGED_FILES = 25;
export const DEFAULT_MAX_SELECTED_TESTS = 60;

const SCAN_DIRS = ['sigil', 'tests', 'bin'];
const RELATIVE_IMPORT_RE =
  /(?:import|export)\s[^'"]*?from\s*['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)|^\s*import\s*['"](\.[^'"]+)['"]|require\(\s*['"](\.[^'"]+)['"]\s*\)/gm;

export function normalizePath(file) {
  return String(file).replaceAll('\\', '/').replace(/^\.\//, '');
}

export function isTestFile(file) {
  return /\.test\.m?js$/.test(normalizePath(file));
}

function isSourceFile(file) {
  return /\.m?js$/.test(normalizePath(file));
}

function isDocsOrWebOnly(file) {
  const f = normalizePath(file);
  return isDocsOnlyFile(f) || f.startsWith('packages/sigil-rooms-web/');
}

/**
 * Returns a fallback reason when a changed file requires running the full core suite,
 * or null when selective test mapping is safe.
 */
export function fullSuiteReasonForFile(file) {
  const f = normalizePath(file);
  if (f === 'package.json' || f === 'package-lock.json') return 'package-manifest';
  if (f.startsWith('sigil/contracts/')) return 'contracts';
  if (f.startsWith('sigil/migrations/')) return 'migrations';
  if (f === '.github/workflows/ci.yml') return 'ci-workflow';
  if (f === 'sigil/scripts/test-quiet.mjs') return 'test-runner';
  if (
    f === 'sigil-dep-audit.mjs' ||
    f === 'dep-audit-lib.mjs' ||
    f === 'sigil-jcs-audit.mjs' ||
    f === 'jcs-audit-lib.mjs'
  ) {
    return 'audit-script';
  }
  if (f.includes('/fixtures/') || /test[-_]?helper/i.test(f) || f.startsWith('tests/helpers/')) {
    return 'shared-test-helper';
  }
  if (!isDocsOrWebOnly(f) && !isSourceFile(f)) return 'non-js-core-file';
  return null;
}

export function collectJsFiles(rootDir = process.cwd()) {
  const files = [];

  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.isFile() && isSourceFile(entry.name)) {
      files.push(entry.name);
    }
  }

  function walk(relDir) {
    const absDir = path.join(rootDir, relDir);
    if (!existsSync(absDir)) return;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
      const relPath = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) walk(relPath);
      else if (entry.isFile() && isSourceFile(entry.name)) files.push(relPath);
    }
  }

  for (const dir of SCAN_DIRS) walk(dir);
  return files.sort();
}

export function extractRelativeImports(source) {
  const specs = [];
  for (const match of source.matchAll(RELATIVE_IMPORT_RE)) {
    const spec = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (spec) specs.push(spec);
  }
  return specs;
}

function resolveImportTarget(fromFile, specifier, jsFileSet) {
  const raw = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  if (jsFileSet.has(raw)) return raw;
  for (const ext of ['.mjs', '.js']) {
    if (jsFileSet.has(`${raw}${ext}`)) return `${raw}${ext}`;
  }
  return null;
}

function owningTestPatterns(sourceFile) {
  const dir = path.posix.dirname(sourceFile);
  const base = path.posix.basename(sourceFile).replace(/\.m?js$/, '');
  const prefix = dir === '.' ? '' : `${dir}/`;
  return {
    exact: new Set([`${prefix}${base}.test.mjs`, `${prefix}${base}.test.js`]),
    subPrefix: `${prefix}${base}.`,
  };
}

export function buildReverseImportGraph(rootDir, jsFiles) {
  const jsFileSet = new Set(jsFiles);
  const reverseDeps = new Map();
  for (const file of jsFiles) reverseDeps.set(file, new Set());

  for (const file of jsFiles) {
    let source;
    try {
      source = readFileSync(path.join(rootDir, file), 'utf8');
    } catch {
      continue;
    }
    for (const spec of extractRelativeImports(source)) {
      const target = resolveImportTarget(file, spec, jsFileSet);
      if (target && target !== file) {
        reverseDeps.get(target)?.add(file);
      }
    }
  }

  return reverseDeps;
}

function findOwningTests(sourceFile, testFiles) {
  const { exact, subPrefix } = owningTestPatterns(sourceFile);
  const matches = [];
  for (const tf of testFiles) {
    if (exact.has(tf) || tf.startsWith(subPrefix)) matches.push(tf);
  }
  return matches;
}

/**
 * Select affected core test files for a changed-file list, or fail closed to full suite.
 * Returns `{ full: true, reason, tests: null }` or `{ full: false, reason, tests: string[] }`.
 */
export function selectChangedTests(
  changedFiles,
  {
    rootDir = process.cwd(),
    maxFiles = DEFAULT_MAX_CHANGED_FILES,
    maxSelectedTests = DEFAULT_MAX_SELECTED_TESTS,
  } = {},
) {
  if (changedFiles == null) return { full: true, reason: 'unknown-diff', tests: null };

  const files = [...new Set(changedFiles.map(normalizePath).filter(Boolean))];
  if (files.length === 0) return { full: true, reason: 'empty-diff', tests: null };
  if (files.length > maxFiles) return { full: true, reason: 'too-many-files', tests: null };

  for (const file of files) {
    const reason = fullSuiteReasonForFile(file);
    if (reason) return { full: true, reason, tests: null };
  }

  const coreJsFiles = files.filter((f) => !isDocsOrWebOnly(f) && isSourceFile(f));
  if (coreJsFiles.length === 0) {
    return { full: false, reason: 'no-core-js-changes', tests: [] };
  }

  const jsFiles = collectJsFiles(rootDir);
  const jsFileSet = new Set(jsFiles);
  const testFiles = jsFiles.filter(isTestFile);
  const reverseDeps = buildReverseImportGraph(rootDir, jsFiles);

  const selected = new Set();
  const visited = new Set();
  const queue = [];

  for (const file of coreJsFiles) {
    if (isTestFile(file)) {
      if (jsFileSet.has(file)) selected.add(file);
      continue;
    }
    if (!jsFileSet.has(file)) {
      return { full: true, reason: 'unknown-source-file', tests: null };
    }
    queue.push(file);
  }

  while (queue.length > 0) {
    const current = queue.shift();
    if (visited.has(current)) continue;
    visited.add(current);

    if (isTestFile(current)) {
      selected.add(current);
      continue;
    }

    for (const ownerTest of findOwningTests(current, testFiles)) {
      selected.add(ownerTest);
    }

    for (const consumer of reverseDeps.get(current) ?? []) {
      if (!visited.has(consumer)) queue.push(consumer);
    }
  }

  if (selected.size > maxSelectedTests) {
    return { full: true, reason: 'too-many-selected-tests', tests: null };
  }

  return { full: false, reason: null, tests: [...selected].sort() };
}

function readStdinSync() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stdin.setEncoding('utf8');
    stdin.on('data', (c) => chunks.push(c));
    stdin.on('end', () => resolve(chunks.join('')));
    stdin.on('error', reject);
  });
}

function parseCliArgs(argv) {
  let base = process.env.CI_BASE_SHA || '';
  let run = false;
  let useStdin = false;
  const files = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--run') run = true;
    else if (arg === '--stdin') useStdin = true;
    else if (arg === '--base' && i + 1 < argv.length) base = argv[++i];
    else if (arg === '--files' && i + 1 < argv.length) {
      files.push(...argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    } else if (!arg.startsWith('-')) {
      files.push(arg);
    }
  }
  return { base, run, useStdin, files };
}

function runNodeScript(args) {
  const res = spawnSync(process.execPath, args, { stdio: 'inherit', windowsHide: true });
  return res.status ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { base, run, useStdin, files } = parseCliArgs(process.argv.slice(2));

  let changedFiles = null;
  if (files.length > 0) {
    changedFiles = files;
  } else if (useStdin) {
    const text = await readStdinSync();
    changedFiles = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } else {
    changedFiles = changedFilesSince(base);
  }

  const selection = selectChangedTests(changedFiles);

  if (!run) {
    console.log(JSON.stringify(selection, null, 2));
    process.exit(0);
  }

  for (const audit of ['sigil-dep-audit.mjs', 'sigil-jcs-audit.mjs']) {
    const status = runNodeScript([audit]);
    if (status !== 0) process.exit(status);
  }

  if (selection.full) {
    console.log(`ci-changed-tests: falling back to full suite (reason=${selection.reason})`);
    process.exit(runNodeScript(['--import', './sigil/scripts/test-quiet.mjs', '--test', '--test-timeout=30000']));
  }

  if (selection.tests.length === 0) {
    console.log('ci-changed-tests: 0 core test files affected; skipping node --test.');
    process.exit(0);
  }

  console.log(`ci-changed-tests: running ${selection.tests.length} selective test file(s):`);
  for (const t of selection.tests) console.log(`  - ${t}`);
  process.exit(
    runNodeScript(['--import', './sigil/scripts/test-quiet.mjs', '--test', '--test-timeout=30000', ...selection.tests]),
  );
}
