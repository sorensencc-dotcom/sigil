// Self-contained guard against copied loopback-host lists.
// Imports only node built-ins so it can be copied onto old commits.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const ALLOWED_FILES = new Set([
  'sigil/contracts/v1/loopback-host.mjs',
]);

const LITERAL_RE = /(['"`])(127\.0\.0\.1|localhost|\[::1\]|::1)\1/g;
const WINDOW_CHARS = 200;
const SOURCE_EXTS = new Set(['.mjs', '.js', '.ts']);
const HINT = 'Inline loopback host list. Import isExactLoopbackHost (or EXACT_LOOPBACK_HOSTNAMES) from sigil/contracts/v1/loopback-host.mjs instead.';

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function findInlineLoopbackLists(source) {
  const hits = [];
  for (const match of source.matchAll(LITERAL_RE)) {
    hits.push({ value: match[2], index: match.index });
  }
  const findings = [];
  for (let i = 0; i < hits.length; i += 1) {
    const start = hits[i];
    for (let j = i + 1; j < hits.length && hits[j].index - start.index <= WINDOW_CHARS; j += 1) {
      if (hits[j].value !== start.value) {
        findings.push({ line: lineNumberAt(source, start.index), pair: [start.value, hits[j].value] });
        break;
      }
    }
  }
  return findings;
}

function shouldSkipFile(name) {
  return name.endsWith('.test.mjs') || /\.spec\.[^/]+$/.test(name);
}

function collectSourceFiles(target, out) {
  if (!fs.existsSync(target)) return;
  const stat = fs.statSync(target);
  if (stat.isFile()) {
    if (SOURCE_EXTS.has(path.extname(target)) && !shouldSkipFile(path.basename(target))) out.push(target);
    return;
  }
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'e2e') continue;
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) collectSourceFiles(full, out);
    else if (SOURCE_EXTS.has(path.extname(entry.name)) && !shouldSkipFile(entry.name)) out.push(full);
  }
}

test('detector self-test flags inline lists and allows shared helper usage', () => {
  assert.ok(findInlineLoopbackLists("const ok = ['127.0.0.1', 'localhost', '[::1]'].includes(h);").length > 0);
  assert.ok(findInlineLoopbackLists("return ip === '127.0.0.1' || ip === '::1';").length > 0);
  assert.equal(findInlineLoopbackLists("import { isExactLoopbackHost } from './loopback-host.mjs';\nconst ok = isExactLoopbackHost(h);").length, 0);
});

test('no source file outside loopback-host.mjs contains an inline loopback host list', () => {
  const files = [];
  for (const rel of ['sigil', 'bin', 'index.js']) {
    collectSourceFiles(path.join(REPO_ROOT, rel), files);
  }
  const violations = [];
  for (const abs of files) {
    const rel = path.relative(REPO_ROOT, abs).split(path.sep).join('/');
    if (ALLOWED_FILES.has(rel)) continue;
    const content = fs.readFileSync(abs, 'utf8');
    const findings = findInlineLoopbackLists(content);
    if (findings.length > 0) {
      violations.push(`${rel}:${findings[0].line}: ${HINT}`);
    }
  }
  assert.deepEqual(violations, [], violations.join('\n'));
});
