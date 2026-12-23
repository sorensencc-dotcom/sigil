import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

const read = (name) => fs.readFileSync(new URL(name, import.meta.url), 'utf8');
const sql = read('./051_boards.sql');

test('051 keeps Done and decision picks honest in the database too', () => {
  assert.match(sql, /CHECK \(state <> 'done' OR evidence_url IS NOT NULL\)/);
  assert.match(sql, /CONSTRAINT board_cards_pick_shape CHECK/);
  assert.match(sql, /UNIQUE \(board_id, created_by_endpoint_id, idempotency_key\)/);
});

test('051 only adds to the rate limit scopes that 047 allows', () => {
  const scopes = (text) => [...text.match(/ADD CONSTRAINT quota_usage_scope_kind_check CHECK \(scope_kind IN \(([^)]*)\)/)[1].matchAll(/'([a-z_]+)'/g)].map((found) => found[1]);
  const previous = fs.readdirSync(new URL('./', import.meta.url)).filter((name) => /^0(?:[0-4]\d|50)_.*\.sql$/.test(name)).sort()
    .map((name) => read(`./${name}`)).filter((text) => text.includes('ADD CONSTRAINT quota_usage_scope_kind_check')).at(-1);
  assert.deepEqual(scopes(sql), [...scopes(previous), 'board_api']);
});
