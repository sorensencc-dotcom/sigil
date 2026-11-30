/**
 * TRM TDD Test Contract: act-sigil-ag-ui-sse-event-adapter
 * Intent: Sigil Ag Ui Sse Event Adapter
 * Target: sigil
 * Merge Risk: LOW (score: 1)
 *
 * Acceptance Criteria:
 * - --ag-ui adapter emits valid AG-UI SSE/WebSocket event streams.
 * - RFC 8785 JCS-signed execution invariants remain intact across bridged events.
 * - Unit tests pass in sigil test suite.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { formatAgUiSseEvent, projectRelayFact } from '../sigil/relay/v1/ag-ui-projection.mjs';

test('AG-UI adapter frames one event as a valid SSE record', () => {
  assert.equal(formatAgUiSseEvent({ type: 'RUN_STARTED', runId: 'run-1' }), 'data: {"type":"RUN_STARTED","runId":"run-1"}\n\n');
});

test('AG-UI projection preserves the JCS-signed envelope binding', () => {
  const envelope = {
    protocol: 'sigil/1', message_id: 'msg-action', conversation_id: 'thread-1',
    message_type: 'room.message', sender: { endpoint_id: 'worker-1', owner_id: 'owner-1' },
    body: { path: '/tmp/a', text: 'deploy' }, context_refs: [], capabilities: ['deploy'],
    idempotency_key: 'idem-1', created_at: '2026-11-29T12:00:00.000Z', expires_at: '2026-11-29T13:00:00.000Z',
  };
  const actionHash = '4f'.repeat(32);
  const result = projectRelayFact({
    type: 'challenge.created',
    capability: 'deploy',
    challenge: { id: 'challenge-1', actionHash, expiresAt: '2026-11-29T12:05:00.000Z', envelope },
  }, {
    threadId: 'thread-1', runId: 'run-1', assigneeEndpointId: 'worker-1',
    relayConfig: { relayOrigin: 'https://relay.example' }, terminal: false,
  });
  const args = result.events.find((event) => event.type === 'TOOL_CALL_ARGS');
  const interrupt = result.events.find((event) => event.type === 'RUN_FINISHED').outcome.interrupts[0];
  assert.deepEqual(JSON.parse(args.delta), envelope.body);
  assert.equal(interrupt.metadata.sigil.action_hash, actionHash);
});
