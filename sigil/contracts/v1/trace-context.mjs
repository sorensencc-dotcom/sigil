import crypto from 'node:crypto';

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE_ID = '00000000000000000000000000000000';
const ZERO_SPAN_ID = '0000000000000000';
const HEX16_RE = /^[0-9a-f]{16}$/;

function fail(field, reason) {
  throw Object.assign(new Error(`Invalid trace context: ${reason}`), {
    code: 'INVALID_ENVELOPE',
    details: { field, reason },
  });
}

export function parseTraceparent(traceparent) {
  if (typeof traceparent !== 'string') return null;
  const match = TRACEPARENT_RE.exec(traceparent);
  if (!match) return null;
  const [, traceId, spanId, traceFlags] = match;
  if (traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) return null;
  return { version: '00', traceId, spanId, traceFlags };
}

export function validateTraceContext(trace) {
  if (!trace || typeof trace !== 'object' || Array.isArray(trace)) {
    fail('trace', 'must be an object');
  }
  const parsed = parseTraceparent(trace.traceparent);
  if (!parsed) {
    fail('trace.traceparent', 'must be a valid W3C traceparent (00-<32hex>-<16hex>-<2hex>)');
  }
  if ('tracestate' in trace && trace.tracestate !== undefined && typeof trace.tracestate !== 'string') {
    fail('trace.tracestate', 'must be a string');
  }
  if ('parent_span_id' in trace && trace.parent_span_id !== undefined) {
    if (typeof trace.parent_span_id !== 'string' || !HEX16_RE.test(trace.parent_span_id) || trace.parent_span_id === ZERO_SPAN_ID) {
      fail('trace.parent_span_id', 'must be a non-zero 16-hex span id');
    }
  }
  return parsed;
}

export function createRootTraceContext({ sampled = true } = {}) {
  const traceId = crypto.randomBytes(16).toString('hex');
  const spanId = crypto.randomBytes(8).toString('hex');
  const flags = sampled ? '01' : '00';
  return {
    traceparent: `00-${traceId}-${spanId}-${flags}`,
  };
}

export function deriveChildTraceContext(parentTrace) {
  if (!parentTrace || typeof parentTrace !== 'object') return undefined;
  const parsed = parseTraceparent(parentTrace.traceparent);
  if (!parsed) return undefined;
  const childSpanId = crypto.randomBytes(8).toString('hex');
  const child = {
    traceparent: `00-${parsed.traceId}-${childSpanId}-${parsed.traceFlags}`,
    parent_span_id: parsed.spanId,
  };
  if (typeof parentTrace.tracestate === 'string' && parentTrace.tracestate.length > 0) {
    child.tracestate = parentTrace.tracestate;
  }
  return child;
}

const ALLOWED_SPAN_ATTRIBUTES = new Set([
  'sigil.message_id',
  'sigil.conversation_id',
  'sigil.message_type',
  'sigil.task_id',
  'sigil.sender_endpoint_id',
  'sigil.recipient_endpoint_id',
  'sigil.queue_id',
  'sigil.status',
]);

export async function emitOtelSpan({
  endpoint = process.env.SIGIL_OTEL_ENDPOINT,
  serviceName = 'sigil-relay',
  spanName,
  trace,
  parentSpanId,
  startTimeMs = Date.now(),
  endTimeMs = Date.now(),
  attributes = {},
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!endpoint || typeof fetchImpl !== 'function') return { emitted: false, reason: 'disabled' };
  const parsed = parseTraceparent(trace?.traceparent);
  if (!parsed) return { emitted: false, reason: 'invalid_trace' };

  const safeAttributes = [];
  for (const [key, value] of Object.entries(attributes)) {
    if (!ALLOWED_SPAN_ATTRIBUTES.has(key) || value == null) continue;
    safeAttributes.push({ key, value: { stringValue: String(value) } });
  }

  const resolvedParent = parentSpanId ?? trace?.parent_span_id;
  const span = {
    traceId: parsed.traceId,
    spanId: parsed.spanId,
    ...(resolvedParent ? { parentSpanId: resolvedParent } : {}),
    name: String(spanName || 'sigil.envelope'),
    kind: 1,
    startTimeUnixNano: String(Math.trunc(startTimeMs) * 1_000_000),
    endTimeUnixNano: String(Math.trunc(endTimeMs) * 1_000_000),
    attributes: safeAttributes,
  };

  const url = `${endpoint.replace(/\/+$/, '')}/v1/traces`;
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        resourceSpans: [{
          resource: { attributes: [{ key: 'service.name', value: { stringValue: serviceName } }] },
          scopeSpans: [{ scope: { name: 'sigil.trace', version: '1' }, spans: [span] }],
        }],
      }),
    });
    return { emitted: Boolean(res?.ok), status: res?.status ?? 0 };
  } catch {
    return { emitted: false, reason: 'transport_error' };
  }
}
