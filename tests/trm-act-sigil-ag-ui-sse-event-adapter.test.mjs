/**
 * TRM TDD Test Contract: act-sigil-ag-ui-sse-event-adapter
 * Intent: Sigil Ag Ui Sse Event Adapter
 * Target: sigil
 * Merge Risk: LOW (score: 1)
 *
 * Acceptance Criteria (scoped to the approved design,
 * docs/superpowers/specs/2026-11-21-sigil-ag-ui-projection-design.md):
 * - The relay's AG-UI run route (POST /v1/ag-ui/runs) frames every event as a valid SSE record.
 *   SSE is the only AG-UI transport; the design rules out a WebSocket binding and a
 *   --ag-ui mode in the MCP stdio connector (its stdout carries MCP JSON-RPC).
 * - An interrupt is emitted only for a challenge bound to a verified, signed envelope, and its
 *   action_hash is that envelope's RFC 8785 JCS canonical hash.
 * - Unit tests pass in sigil test suite.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { formatAgUiSseEvent, projectRelayFact } from '../sigil/relay/v1/ag-ui-projection.mjs';
import { formatAgUiSseEvent as formatFromRelayEntry } from '../sigil/relay/v1/http-server.mjs';
import { bindChallengeEnvelope, envelopeHash } from '../sigil/relay/v1/approval-envelope.mjs';
import { signedBytes } from '../sigil/relay/v1/validate-envelope.mjs';
import { entryFromRegistryRow } from '../sigil/relay/v1/trusted-endpoint.mjs';

const NOW = new Date('2026-11-29T12:01:00.000Z');

function signedWorld() {
  const keys = crypto.generateKeyPairSync('ed25519');
  const entry = entryFromRegistryRow({ endpoint_id: 'worker-1', owner_id: 'owner-1', status: 'active', key_id: 'key-worker-1', public_key: keys.publicKey });
  const envelope = {
    protocol: 'sigil/1', message_id: 'msg-action', conversation_id: 'thread-1',
    message_type: 'room.message', sender: { endpoint_id: 'worker-1', owner_id: 'owner-1' },
    body: { path: '/tmp/a', text: 'deploy' }, context_refs: [], capabilities: ['deploy'],
    idempotency_key: 'idem-1', created_at: '2026-11-29T12:00:00.000Z', expires_at: '2026-11-29T13:00:00.000Z',
    signature: { algorithm: 'Ed25519', key_id: 'key-worker-1', value: '' },
  };
  envelope.signature.value = crypto.sign(null, signedBytes(envelope), keys.privateKey).toString('base64url');
  return { keys, entry, envelope };
}

const bind = (w, { envelope = w.envelope, actionHash } = {}) => bindChallengeEnvelope({ envelope, actionHash, principalEndpointId: 'worker-1', entry: w.entry, now: NOW });

// RFC 8785 for this fixture, written independently of the relay's canonicalizer: every value
// is a string, array, null or object, so JCS is UTF-8 JSON with object keys sorted by code unit.
function jcs(value) {
  if (Array.isArray(value)) return `[${value.map(jcs).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${jcs(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
const independentHash = (envelope) => {
  const { signature, ...unsigned } = envelope;
  return crypto.createHash('sha256').update(Buffer.from(jcs(unsigned), 'utf8')).digest('hex');
};

const project = (challenge) => projectRelayFact({ type: 'challenge.created', capability: 'deploy', challenge }, {
  threadId: 'thread-1', runId: 'run-1', assigneeEndpointId: 'worker-1',
  relayConfig: { relayOrigin: 'https://relay.example' }, terminal: false,
});

test('AG-UI adapter frames one event as a valid SSE record', () => {
  assert.equal(formatAgUiSseEvent({ type: 'RUN_STARTED', runId: 'run-1' }), 'data: {"type":"RUN_STARTED","runId":"run-1"}\n\n');
});

test('the SSE formatter is reachable from the package ./relay entry', () => {
  assert.equal(formatFromRelayEntry, formatAgUiSseEvent);
});

test('AG-UI interrupt carries the canonical hash of the verified signed envelope', () => {
  const w = signedWorld();
  const bound = bind(w, { actionHash: independentHash(w.envelope) });
  const result = project({ id: 'challenge-1', actionHash: bound.actionHash, expiresAt: '2026-11-29T12:05:00.000Z', envelope: bound.envelope });

  const args = result.events.find((event) => event.type === 'TOOL_CALL_ARGS');
  const interrupt = result.events.find((event) => event.type === 'RUN_FINISHED').outcome.interrupts[0];
  const hash = interrupt.metadata.sigil.action_hash;

  // The interrupt's hash is the RFC 8785 canonical hash of the exact envelope the sender signed,
  // checked against a digest derived without the relay's own helpers.
  assert.equal(hash, independentHash(w.envelope));
  assert.equal(hash, envelopeHash(w.envelope));
  assert.ok(crypto.verify(null, signedBytes(w.envelope), w.keys.publicKey, Buffer.from(w.envelope.signature.value, 'base64url')));
  // The arguments shown to the AG-UI client are the signed body, so rebuilding the envelope
  // from them reproduces the bound hash.
  assert.equal(envelopeHash({ ...w.envelope, body: JSON.parse(args.delta) }), hash);
  assert.equal(interrupt.toolCallId, w.envelope.message_id);
  // No projected event or SSE frame carries the signature.
  for (const event of result.events) {
    assert.ok(!JSON.stringify(event).includes(w.envelope.signature.value), event.type);
    assert.ok(!formatAgUiSseEvent(event).includes(w.envelope.signature.value), event.type);
  }
});

test('a tampered envelope is never bound, so no interrupt can show one action while approving another', () => {
  const w = signedWorld();
  const tampered = { ...w.envelope, body: { ...w.envelope.body, path: '/etc' } };
  assert.notEqual(envelopeHash(tampered), envelopeHash(w.envelope));
  assert.throws(() => bind(w, { envelope: tampered }), (error) => error.code === 'INVALID_SIGNATURE');
});

test('a challenge whose action hash differs from the signed envelope is never bound', () => {
  const w = signedWorld();
  assert.throws(() => bind(w, { actionHash: '4f'.repeat(32) }), (error) => error.code === 'INVALID_ACTION');
});

test('a challenge with no bound envelope emits no interrupt', () => {
  const result = project({ id: 'challenge-2', actionHash: '4f'.repeat(32), expiresAt: '2026-11-29T12:05:00.000Z' });
  assert.deepEqual(result.events, []);
});
