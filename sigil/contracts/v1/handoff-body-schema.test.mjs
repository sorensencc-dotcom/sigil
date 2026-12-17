import test from 'node:test';
import assert from 'node:assert/strict';
import { isHandoffBody, validateHandoffBody, HANDOFF_SUMMARY_MAX, HANDOFF_LIST_MAX, HANDOFF_ITEM_MAX } from './handoff-body-schema.mjs';

const handoff = { summary: 'Shipped the compact read.', decisions: ['Keep the default full.'], remaining: ['Measure one page.'], links: ['docs/handoff.md'] };

test('a nested handoff object is valid and a non-handoff body is left alone', () => {
  assert.equal(isHandoffBody({ handoff }), true);
  assert.equal(isHandoffBody({ kind: 'handoff', summary: 'done' }), true);
  assert.equal(isHandoffBody({ type: 'handoff', summary: 'done' }), true);
  assert.equal(isHandoffBody({ text: 'hello', extra: 1 }), false);
  assert.equal(isHandoffBody({ handoff: null }), false);
  assert.equal(isHandoffBody({ handoff: [] }), false);
  assert.equal(isHandoffBody(null), false);
  assert.doesNotThrow(() => validateHandoffBody({ text: 'hello', priority: 'high', handoff: 'nope' }));
  assert.doesNotThrow(() => validateHandoffBody({ handoff, task_id: 'task_1', status: 'completed' }));
});

test('kind or type handoff validates the same fields at the top level and keeps other fields', () => {
  assert.doesNotThrow(() => validateHandoffBody({ kind: 'handoff', summary: 'done', task_id: 'task_1', status: 'completed' }));
  assert.doesNotThrow(() => validateHandoffBody({ type: 'handoff', summary: 'done', failed_attempts: ['relay ignored view'] }));
  assert.throws(() => validateHandoffBody({ kind: 'handoff', task_id: 'task_1' }), (error) => error.code === 'INVALID_ENVELOPE' && error.details.field === 'summary');
});

test('rejects a missing summary, a blank summary, the wrong types, and an unknown handoff field', () => {
  const cases = [
    [{ handoff: {} }, 'handoff.summary'],
    [{ handoff: { summary: '   ' } }, 'handoff.summary'],
    [{ handoff: { summary: 'x'.repeat(HANDOFF_SUMMARY_MAX + 1) } }, 'handoff.summary'],
    [{ handoff: { summary: 'ok', decisions: 'ship it' } }, 'handoff.decisions'],
    [{ handoff: { summary: 'ok', remaining: [''] } }, 'handoff.remaining'],
    [{ handoff: { summary: 'ok', links: ['x'.repeat(HANDOFF_ITEM_MAX + 1)] } }, 'handoff.links'],
    [{ handoff: { summary: 'ok', failed_attempts: Array.from({ length: HANDOFF_LIST_MAX + 1 }, () => 'x') } }, 'handoff.failed_attempts'],
    [{ handoff: { summary: 'ok', note: 'extra' } }, 'handoff.note'],
  ];
  for (const [body, field] of cases) {
    assert.throws(() => validateHandoffBody(body), (error) => error.code === 'INVALID_ENVELOPE' && error.details.field === field && error.message.startsWith('Invalid handoff body:'), field);
  }
});
