import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRootTraceContext,
  deriveChildTraceContext,
  emitOtelSpan,
  parseTraceparent,
  validateTraceContext,
} from './trace-context.mjs';

test('createRootTraceContext creates a valid W3C traceparent and parses cleanly', () => {
  const root = createRootTraceContext();
  const parsed = validateTraceContext(root);
  assert.equal(parsed.version, '00');
  assert.equal(parsed.traceFlags, '01');
  assert.equal(parsed.traceId.length, 32);
  assert.equal(parsed.spanId.length, 16);
});

test('deriveChildTraceContext preserves traceId and links parent_span_id', () => {
  const root = createRootTraceContext();
  const rootParsed = parseTraceparent(root.traceparent);
  const child = deriveChildTraceContext({ ...root, tracestate: 'sigil=1' });
  const childParsed = validateTraceContext(child);

  assert.equal(childParsed.traceId, rootParsed.traceId);
  assert.notEqual(childParsed.spanId, rootParsed.spanId);
  assert.equal(child.parent_span_id, rootParsed.spanId);
  assert.equal(child.tracestate, 'sigil=1');
});

test('validateTraceContext rejects malformed or zero traceparent', () => {
  assert.throws(() => validateTraceContext({ traceparent: 'bad' }), { code: 'INVALID_ENVELOPE' });
  assert.throws(
    () => validateTraceContext({ traceparent: '00-00000000000000000000000000000000-1111111111111111-01' }),
    { code: 'INVALID_ENVELOPE' },
  );
  assert.throws(
    () => validateTraceContext({ traceparent: '00-11111111111111111111111111111111-0000000000000000-01' }),
    { code: 'INVALID_ENVELOPE' },
  );
});

test('emitOtelSpan is no-op without endpoint and strips non-structural attributes when enabled', async () => {
  const root = createRootTraceContext();
  const disabled = await emitOtelSpan({ endpoint: '', spanName: 'test', trace: root });
  assert.equal(disabled.emitted, false);

  let captured = null;
  const res = await emitOtelSpan({
    endpoint: 'http://127.0.0.1:4318',
    spanName: 'sigil.task.result',
    trace: root,
    attributes: {
      'sigil.task_id': 'task_1',
      'sigil.body_secret': 'must-not-leak',
    },
    fetchImpl: async (url, init) => {
      captured = { url, body: JSON.parse(init.body) };
      return { ok: true, status: 200 };
    },
  });
  assert.equal(res.emitted, true);
  assert.equal(captured.url, 'http://127.0.0.1:4318/v1/traces');
  const attrs = captured.body.resourceSpans[0].scopeSpans[0].spans[0].attributes;
  assert.deepEqual(attrs, [{ key: 'sigil.task_id', value: { stringValue: 'task_1' } }]);
});
