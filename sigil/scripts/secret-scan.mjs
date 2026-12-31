import { execFileSync } from 'node:child_process';

const PATTERNS = [
  { name: 'connection-string-credential', re: /:\/\/[^\s'"/]+:[^\s'"/@]+@[^\s'"/]+/g },
  { name: 'generic-password-assignment', re: /\b(password|passwd|pwd)\s*[:=]\s*['"][^'"\s]{4,}['"]/gi },
  { name: 'generic-api-key-assignment', re: /\b(api[_-]?key|secret|token)\s*[:=]\s*['"][^'"\s]{8,}['"]/gi },
  { name: 'aws-access-key-id', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'private-key-block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
];

const ALLOWLIST = [
  // Disposable test fixture token used across connector unit tests
  /local-secret/,
  /FIXTURE-ONLY-not-a-real-secret/,
  /not-for-clients/,
  /<local-dev-password>/,
  /sigil:sigil_password@(localhost|127\.0\.0\.1)/,
  /postgres:(supersecret|\[REDACTED_PASSWORD\])@localhost/,
  /:\/\/(user:pass@host|\$\{user\}:\[REDACTED_PASSWORD\]@\$\{host\})/,
];

// The default maxBuffer is 1 MiB; a larger file would fail with ENOBUFS.
const GIT_OPTIONS = { encoding: 'utf8', maxBuffer: Infinity };

function stagedFiles() {
  // -z keeps non-ASCII names unquoted. Submodule entries have no content to show.
  // R and T: a file renamed and edited in one commit, or one whose type changed
  // (a symlink replaced by a file), carries new content too. -z lists a rename's
  // new path only with --name-only.
  return execFileSync('git', ['diff', '--cached', '--name-only', '-z', '--ignore-submodules=all', '--diff-filter=ACMRT'], GIT_OPTIONS)
    .split('\0')
    .filter(Boolean)
    .filter((f) => !/\.(png|jpg|jpeg|gif|ico|lock)$/i.test(f));
}

// A file that cannot be read throws, so the commit is blocked instead of passing unscanned.
function stagedContent(file) {
  return execFileSync('git', ['show', `:${file}`], GIT_OPTIONS);
}

let hits = [];
for (const file of stagedFiles()) {
  const content = stagedContent(file);
  if (!content) continue;
  for (const { name, re } of PATTERNS) {
    const matches = content.match(re) || [];
    for (const m of matches) {
      if (ALLOWLIST.some((a) => a.test(m))) continue;
      hits.push(`${file}: ${name} -> ${m.slice(0, 60)}`);
    }
  }
}

if (hits.length) {
  console.error('\nsecret-scan: possible credential(s) in staged changes:\n');
  for (const h of hits) console.error('  ' + h);
  console.error('\nIf this is a false positive (fixture data, disposable local/CI-only credential),');
  console.error('rename the string so it does not look like a real secret, or add it to ALLOWLIST');
  console.error('in sigil/scripts/secret-scan.mjs with a comment explaining why.\n');
  process.exit(1);
}
