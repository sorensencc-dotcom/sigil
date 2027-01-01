import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

const sql = fs.readFileSync(new URL('./058_board_wake_dispatch_claim.sql', import.meta.url), 'utf8');

// Line comments and block comments are not statements. A check that matches
// the file text, comments included, still passes when the ALTER is commented out.
function executableSql(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !/^\s*--/.test(line))
    .join('\n');
}

function assertDispatchClaimColumn(source) {
  const executable = executableSql(source);
  assert.match(executable, /ALTER TABLE board_wakes\s+ADD COLUMN dispatch_claimed_at TIMESTAMPTZ NULL/);
}

test('058 adds a nullable bridge dispatch claim on board_wakes', () => {
  assertDispatchClaimColumn(sql);
});

test('a commented-out copy of 058 fails the schema assertion', () => {
  const commented = sql.split('\n').map((line) => (line.trim() ? `-- ${line}` : line)).join('\n');
  assert.throws(() => assertDispatchClaimColumn(commented));
  assert.throws(() => assertDispatchClaimColumn(`/*\n${sql}\n*/`));
});
