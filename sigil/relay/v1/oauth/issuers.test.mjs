import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { GITHUB_ISSUER, GOOGLE_ISSUER } from './issuers.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SOURCE_OF_TRUTH = 'sigil/relay/v1/oauth/issuers.mjs';

// Matches exact quoted string literals with matching ', ", or ` delimiters.
const ISSUER_LITERAL_RE = /(['"`])(?:https:\/\/github\.com|https:\/\/accounts\.google\.com)\1/;

function findIssuerLiterals(relPath, content) {
  const hits = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    // Skip single-line comments (e.g. JSDoc/inline prose quoting an issuer in backticks).
    if (lines[i].trimStart().startsWith('//')) continue;
    if (ISSUER_LITERAL_RE.test(lines[i])) {
      hits.push(`${relPath}:${i + 1}: Issuer URL literal. Import GITHUB_ISSUER / GOOGLE_ISSUER from sigil/relay/v1/oauth/issuers.mjs instead.`);
    }
  }
  return hits;
}

function shouldSkipFile(name) {
  return name.endsWith('.test.mjs') || /\.spec\./.test(name);
}

function collectFiles(targetPath, out = []) {
  if (!fs.existsSync(targetPath)) return out;
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    if (!shouldSkipFile(path.basename(targetPath))) out.push(targetPath);
    return out;
  }
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'e2e') continue;
    const full = path.join(targetPath, entry.name);
    if (entry.isDirectory()) collectFiles(full, out);
    else if (entry.isFile() && !shouldSkipFile(entry.name)) out.push(full);
  }
  return out;
}

test('issuer constants have the exact values and google.mjs re-exports the same GOOGLE_ISSUER', async () => {
  assert.equal(GITHUB_ISSUER, 'https://github.com');
  assert.equal(GOOGLE_ISSUER, 'https://accounts.google.com');
  const google = await import('./providers/google.mjs');
  assert.strictEqual(google.GOOGLE_ISSUER, GOOGLE_ISSUER);
});

test('detector self-test catches exact quoted issuer literals and ignores URLs with paths', () => {
  assert.equal(findIssuerLiterals('a.mjs', "const x = 'https://github.com';").length, 1);
  assert.equal(findIssuerLiterals('a.mjs', 'const x = "https://github.com";').length, 1);
  assert.equal(findIssuerLiterals('a.mjs', 'const x = `https://github.com`;').length, 1);
  assert.equal(findIssuerLiterals('a.mjs', "const x = 'https://accounts.google.com';").length, 1);
  assert.equal(findIssuerLiterals('a.mjs', 'const x = "https://accounts.google.com";').length, 1);
  assert.equal(findIssuerLiterals('a.mjs', 'const x = `https://accounts.google.com`;').length, 1);

  assert.equal(findIssuerLiterals('a.mjs', "const u = 'https://github.com/login/oauth/authorize';").length, 0);
  assert.equal(findIssuerLiterals('a.mjs', "const u = 'https://accounts.google.com/o/oauth2/v2/auth';").length, 0);
  assert.equal(findIssuerLiterals('a.mjs', "const u = 'https://github.com/';").length, 0);
  assert.equal(findIssuerLiterals('a.mjs', "const u = 'https://api.github.com';").length, 0);
  assert.equal(findIssuerLiterals('a.mjs', "const u = 'https://github.com\";").length, 0);
  assert.equal(findIssuerLiterals('a.mjs', '  // example: `https://accounts.google.com`').length, 0);
  assert.equal(findIssuerLiterals('a.mjs', "const x = 'https://github.com'; // inline comment").length, 1);

  const lineHits = findIssuerLiterals('dir/file.mjs', "line1\nconst x = 'https://github.com';\nline3");
  assert.deepEqual(lineHits, [
    'dir/file.mjs:2: Issuer URL literal. Import GITHUB_ISSUER / GOOGLE_ISSUER from sigil/relay/v1/oauth/issuers.mjs instead.',
  ]);
});

test('no file outside sigil/relay/v1/oauth/issuers.mjs contains an exact quoted issuer URL literal', () => {
  const files = [
    ...collectFiles(path.join(REPO_ROOT, 'sigil')),
    ...collectFiles(path.join(REPO_ROOT, 'bin')),
    ...collectFiles(path.join(REPO_ROOT, 'index.js')),
  ];
  const violations = [];
  for (const file of files) {
    const rel = path.relative(REPO_ROOT, file).split(path.sep).join('/');
    if (rel === SOURCE_OF_TRUTH) continue;
    const content = fs.readFileSync(file, 'utf8');
    violations.push(...findIssuerLiterals(rel, content));
  }
  assert.equal(violations.length, 0, violations.join('\n'));
});
