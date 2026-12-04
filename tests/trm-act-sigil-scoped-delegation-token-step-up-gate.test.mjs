/**
 * TRM TDD Test Contract: act-sigil-scoped-delegation-token-step-up-gate
 * Intent: Sigil Scoped Delegation Token Step Up Gate
 * Target: sigil
 * Issue: https://github.com/sorensencc-dotcom/sigil/issues/284
 *
 * Acceptance Criteria:
 * - Scoped read-only delegation tokens issued and revocable in `sigil`.
 * - Mutating tool calls blocked unless explicit step-up confirmation is present.
 * - Unit tests pass in `sigil` test suite.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDelegationGate,
  OPERATION_ACCESS,
  READ_ONLY_SCOPE
} from '../sigil/connectors/v1/delegation-gate.mjs';
import { createMcpHandler, TOOLS } from '../sigil/connectors/v1/mcp-handler.mjs';

const MUTATING_CALLS = [
  ['sigil_send_task', 'sendTask', { value: 'x' }],
  ['sigil_ack_delivery', 'ackDelivery', { delivery_id: 'd1' }],
  ['sigil_post_message', 'postMessage', { room_id: 'r1', text: 'hi' }],
  ['sigil_dispatch_task', 'dispatchTask', { room_id: 'r1', task_id: 't1', instruction: 'go', assignee: 'a' }]
];

function fakeClock(start = Date.parse('2026-12-04T12:00:00Z')) {
  let current = start;
  return { now: () => current, advance: (ms) => { current += ms; } };
}

function spyRuntime() {
  const calls = [];
  const op = (name) => async (input) => { calls.push([name, input]); return { ok: name }; };
  return {
    calls,
    runtime: {
      runtime: 'codex',
      sendTask: op('sendTask'),
      checkInbox: op('checkInbox'),
      getResult: op('getResult'),
      ackDelivery: op('ackDelivery'),
      requestApproval: op('requestApproval'),
      resolveContext: op('resolveContext'),
      listRooms: op('listRooms'),
      readRoom: op('readRoom'),
      postMessage: op('postMessage'),
      dispatchTask: op('dispatchTask'),
      myMentions: op('myMentions')
    }
  };
}

async function capture(fn) {
  const writes = [];
  const original = process.stdout.write;
  process.stdout.write = (value) => { writes.push(JSON.parse(value)); return true; };
  try { await fn(); } finally { process.stdout.write = original; }
  return writes;
}

function call(handler, id, name, args, meta) {
  return handler({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } });
}

test('issued delegation tokens are opaque, read-only scoped, and verify until revoked', () => {
  const clock = fakeClock();
  const gate = createDelegationGate({ now: clock.now });
  const issued = gate.issue({ subject: 'agent:reviewer', ttlMs: 60_000 });

  assert.equal(typeof issued.token, 'string');
  assert.ok(issued.token.length >= 40);
  assert.equal(issued.scope, READ_ONLY_SCOPE);
  assert.equal(issued.subject, 'agent:reviewer');
  assert.equal(issued.expiresAt, new Date(clock.now() + 60_000).toISOString());

  const grant = gate.verify(issued.token);
  assert.equal(grant.subject, 'agent:reviewer');
  assert.equal(grant.scope, READ_ONLY_SCOPE);
  assert.equal(grant.tokenId, issued.tokenId);

  assert.equal(gate.revoke(issued.token), true);
  assert.throws(() => gate.verify(issued.token), { code: 'DELEGATION_TOKEN_REVOKED' });
  assert.equal(gate.revoke(issued.token), false);
});

test('delegation tokens can be revoked by token id', () => {
  const gate = createDelegationGate();
  const issued = gate.issue({ subject: 'agent:a' });
  assert.equal(gate.revokeById(issued.tokenId), true);
  assert.throws(() => gate.verify(issued.token), { code: 'DELEGATION_TOKEN_REVOKED' });
});

test('delegation token verification rejects unknown and expired tokens', () => {
  const clock = fakeClock();
  const gate = createDelegationGate({ now: clock.now });
  assert.throws(() => gate.verify('not-a-real-value'), { code: 'DELEGATION_TOKEN_UNKNOWN' });
  assert.throws(() => gate.verify(''), { code: 'DELEGATION_TOKEN_UNKNOWN' });

  const issued = gate.issue({ subject: 'agent:a', ttlMs: 1000 });
  clock.advance(1000);
  assert.throws(() => gate.verify(issued.token), { code: 'DELEGATION_TOKEN_EXPIRED' });
});

test('issue rejects a missing subject and a non-positive ttl', () => {
  const gate = createDelegationGate();
  assert.throws(() => gate.issue({}), { code: 'INVALID_DELEGATION_REQUEST' });
  assert.throws(() => gate.issue({ subject: 'a', ttlMs: 0 }), { code: 'INVALID_DELEGATION_REQUEST' });
});

test('every MCP tool operation is classified read or mutate', async () => {
  const writes = await capture(() => createMcpHandler({ runtime: 'codex' })({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  assert.equal(writes[0].result.tools.length, Object.keys(OPERATION_ACCESS).length);
  for (const [name, , operation] of TOOLS) {
    assert.ok(['read', 'mutate'].includes(OPERATION_ACCESS[operation]), `${name} has no access class`);
  }
  for (const [, operation] of MUTATING_CALLS) assert.equal(OPERATION_ACCESS[operation], 'mutate');
  for (const operation of ['checkInbox', 'getResult', 'resolveContext', 'listRooms', 'readRoom', 'myMentions', 'requestApproval']) {
    assert.equal(OPERATION_ACCESS[operation], 'read');
  }
});

test('gated MCP handler requires a valid delegation token for every call', async () => {
  const gate = createDelegationGate();
  const { runtime, calls } = spyRuntime();
  const handler = createMcpHandler(runtime, { delegation: gate });
  const issued = gate.issue({ subject: 'agent:a' });
  gate.revoke(issued.token);

  const writes = await capture(async () => {
    await call(handler, 1, 'sigil_check_inbox', {});
    await call(handler, 2, 'sigil_check_inbox', {}, { sigil_delegation_token: issued.token });
  });
  assert.equal(calls.length, 0);
  assert.equal(writes[0].error.code, -32003);
  assert.match(writes[0].error.message, /delegation token/i);
  assert.equal(writes[1].error.code, -32003);
  assert.match(writes[1].error.message, /revoked/i);
});

test('read-only tools run with a delegation token and no step-up', async () => {
  const gate = createDelegationGate();
  const { runtime, calls } = spyRuntime();
  const handler = createMcpHandler(runtime, { delegation: gate });
  const { token } = gate.issue({ subject: 'agent:a' });

  const writes = await capture(async () => {
    await call(handler, 1, 'sigil_read_room', { room_id: 'r1' }, { sigil_delegation_token: token });
    await call(handler, 2, 'sigil_request_approval', { action: 'post' }, { sigil_delegation_token: token });
  });
  assert.deepEqual(calls.map(([name]) => name), ['readRoom', 'requestApproval']);
  assert.equal(JSON.parse(writes[0].result.content[0].text).ok, 'readRoom');
});

test('mutating tools are blocked without explicit step-up confirmation', async () => {
  const gate = createDelegationGate();
  const { runtime, calls } = spyRuntime();
  const handler = createMcpHandler(runtime, { delegation: gate });
  const { token } = gate.issue({ subject: 'agent:a' });

  const writes = await capture(async () => {
    let id = 0;
    for (const [name, , args] of MUTATING_CALLS) {
      await call(handler, ++id, name, args, { sigil_delegation_token: token });
      await call(handler, ++id, name, { ...args, step_up: true, sigil_step_up: 'yes' }, { sigil_delegation_token: token });
      await call(handler, ++id, name, args, { sigil_delegation_token: token, sigil_step_up: 'forged-confirmation' });
    }
  });
  assert.equal(calls.length, 0);
  assert.equal(writes.length, MUTATING_CALLS.length * 3);
  for (const write of writes) {
    assert.equal(write.error.code, -32004);
    assert.match(write.error.message, /step-up/i);
  }
});

test('a step-up confirmation allows exactly one matching mutating call', async () => {
  const clock = fakeClock();
  const gate = createDelegationGate({ now: clock.now });
  const { runtime, calls } = spyRuntime();
  const handler = createMcpHandler(runtime, { delegation: gate });
  const { token } = gate.issue({ subject: 'agent:a' });
  const args = { room_id: 'r1', text: 'ship it', mentions: ['b', 'c'] };
  const reordered = { mentions: ['b', 'c'], text: 'ship it', room_id: 'r1' };

  const stepUp = gate.confirmStepUp({ token, operation: 'postMessage', args, confirmedBy: 'human:chris' });
  assert.equal(typeof stepUp.confirmationId, 'string');
  assert.equal(stepUp.operation, 'postMessage');
  assert.equal(stepUp.confirmedBy, 'human:chris');

  const writes = await capture(async () => {
    await call(handler, 1, 'sigil_post_message', reordered, { sigil_delegation_token: token, sigil_step_up: stepUp.confirmationId });
    await call(handler, 2, 'sigil_post_message', args, { sigil_delegation_token: token, sigil_step_up: stepUp.confirmationId });
  });
  assert.deepEqual(calls, [['postMessage', reordered]]);
  assert.equal(JSON.parse(writes[0].result.content[0].text).ok, 'postMessage');
  assert.equal(writes[1].error.code, -32004);
});

test('a step-up confirmation is bound to its operation, arguments, token, and lifetime', async () => {
  const clock = fakeClock();
  const gate = createDelegationGate({ now: clock.now, stepUpTtlMs: 5000 });
  const { runtime, calls } = spyRuntime();
  const handler = createMcpHandler(runtime, { delegation: gate });
  const first = gate.issue({ subject: 'agent:a' });
  const second = gate.issue({ subject: 'agent:b' });
  const args = { room_id: 'r1', text: 'one' };
  const confirm = () => gate.confirmStepUp({ token: first.token, operation: 'postMessage', args, confirmedBy: 'human:chris' }).confirmationId;

  const wrongArgs = confirm();
  const wrongOp = confirm();
  const wrongToken = confirm();
  const expired = confirm();
  clock.advance(5000);

  const writes = await capture(async () => {
    await call(handler, 1, 'sigil_post_message', { room_id: 'r1', text: 'two' }, { sigil_delegation_token: first.token, sigil_step_up: wrongArgs });
    await call(handler, 2, 'sigil_send_task', args, { sigil_delegation_token: first.token, sigil_step_up: wrongOp });
    await call(handler, 3, 'sigil_post_message', args, { sigil_delegation_token: second.token, sigil_step_up: wrongToken });
    await call(handler, 4, 'sigil_post_message', args, { sigil_delegation_token: first.token, sigil_step_up: expired });
  });
  assert.equal(calls.length, 0);
  for (const write of writes) assert.equal(write.error.code, -32004);
});

test('step-up confirmation requires a live token, a mutating operation, and a confirmer', () => {
  const gate = createDelegationGate();
  const { token } = gate.issue({ subject: 'agent:a' });
  assert.throws(() => gate.confirmStepUp({ token, operation: 'postMessage', args: {} }), { code: 'INVALID_STEP_UP_REQUEST' });
  assert.throws(() => gate.confirmStepUp({ token, operation: 'readRoom', args: {}, confirmedBy: 'human:chris' }), { code: 'INVALID_STEP_UP_REQUEST' });
  gate.revoke(token);
  assert.throws(() => gate.confirmStepUp({ token, operation: 'postMessage', args: {}, confirmedBy: 'human:chris' }), { code: 'DELEGATION_TOKEN_REVOKED' });
});

test('revoking a token invalidates its outstanding step-up confirmations', async () => {
  const gate = createDelegationGate();
  const { runtime, calls } = spyRuntime();
  const handler = createMcpHandler(runtime, { delegation: gate });
  const { token } = gate.issue({ subject: 'agent:a' });
  const args = { value: 'x' };
  const { confirmationId } = gate.confirmStepUp({ token, operation: 'sendTask', args, confirmedBy: 'human:chris' });
  gate.revoke(token);

  const writes = await capture(() => call(handler, 1, 'sigil_send_task', args, { sigil_delegation_token: token, sigil_step_up: confirmationId }));
  assert.equal(calls.length, 0);
  assert.equal(writes[0].error.code, -32003);
});
