import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRelayServer } from './http-server.mjs';

const taskId = 'task_1';
const threadId = 'room_1';
const taskMessage = { room_seq: '1', envelope: { message_id: 'msg_task', conversation_id: threadId, message_type: 'task.request', sender: { endpoint_id: 'ep_human' }, body: { task_id: taskId, instruction: 'run' } } };
// Challenges expire a day after the test runs, so the fixtures never age out.
const challengeExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
const resultMessage = { room_seq: '2', envelope: { message_id: 'msg_result', conversation_id: threadId, message_type: 'task.result', sender: { endpoint_id: 'ep_worker' }, body: { task_id: taskId, status: 'completed', summary: 'done' } } };

function makeServer(overrides = {}) {
  const history = overrides.history ?? [taskMessage];
  const repository = {
    async isConversationMember() { return true; },
    async lookupTaskRequest() { return { message_id: 'msg_task', recipientEndpointId: 'ep_worker' }; },
    async listRoomMessages(_room, afterSeq) { return history.filter((row) => BigInt(row.room_seq) > BigInt(afterSeq)); },
    async listRoomMessagesBefore(_room, beforeSeq, limit) { return history.filter((row) => beforeSeq == null || BigInt(row.room_seq) < BigInt(beforeSeq)).slice(-limit); },
    async lookupTaskResult() { return null; },
    // human_1 owns the worker that asks for approvals, so by default the caller
    // (ep_human, signed in as human_1) is the approver (issue 372).
    async lookupTrustedEndpoint(endpointId) {
      if (endpointId === 'ep_worker') return { endpoint_id: 'ep_worker', owner_id: 'human_1', kind: 'agent' };
      if (endpointId === 'ep_human') return { endpoint_id: 'ep_human', owner_id: 'human_1', kind: 'human' };
      return null;
    },
    ...(overrides.repository ?? {}),
  };
  const server = createRelayServer({
    registry: new Map(), repository, relayOrigin: 'https://relay.example',
    authenticate: overrides.authenticate ?? (async () => ({ endpoint_id: 'ep_human', owner_id: 'human_1', human_id: 'human_1' })),
    ...overrides.options,
  });
  return server;
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, resolve));
  return server.address().port;
}

async function post(port, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ port, method: 'POST', path: '/v1/ag-ui/runs', headers: { 'content-type': 'application/json', authorization: 'Bearer test' } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

async function dropPostAfterSnapshot(port, body) {
  return new Promise((resolve, reject) => {
    let streamed = '';
    const request = http.request({ port, method: 'POST', path: '/v1/ag-ui/runs', headers: { 'content-type': 'application/json', authorization: 'Bearer test' } }, (response) => {
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        streamed += chunk;
        if (streamed.includes('MESSAGES_SNAPSHOT')) {
          request.destroy();
          resolve(streamed);
        }
      });
      response.on('error', () => resolve(streamed));
    });
    request.on('error', () => { if (streamed.includes('MESSAGES_SNAPSHOT')) resolve(streamed); else reject(new Error('AG-UI resume stream did not start')); });
    request.end(JSON.stringify(body));
    setTimeout(() => reject(new Error('AG-UI resume stream did not start')), 2000).unref();
  });
}

const input = (extra = {}) => ({ threadId, runId: 'run_1', protocolVersion: '1.0', forwardedProps: { sigil: { task_id: taskId } }, ...extra });

test('AG-UI runs reject unauthenticated clients and malformed input', async (t) => {
  const unauthenticated = makeServer({ authenticate: async () => null });
  const port = await listen(unauthenticated);
  t.after(() => { unauthenticated.closeAllConnections(); unauthenticated.close(); });
  assert.equal((await post(port, input())).status, 401);
  const authenticated = makeServer();
  const authenticatedPort = await listen(authenticated);
  t.after(() => { authenticated.closeAllConnections(); authenticated.close(); });
  assert.equal((await post(authenticatedPort, { threadId, runId: 'run_2' })).status, 400);
});

test('AG-UI runs reject foreign conversations', async (t) => {
  const server = makeServer({ repository: { async isConversationMember() { return false; } } });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await post(port, input());
  assert.equal(response.status, 403);
  assert.equal(JSON.parse(response.text).code, 'FOREIGN_CONVERSATION');
});

test('AG-UI runs reuse the browser origin allowlist for preflight', async (t) => {
  const server = makeServer({ options: { allowedOrigins: ['https://rooms.example'] } });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const preflight = (origin) => new Promise((resolve, reject) => {
    const req = http.request({ port, method: 'OPTIONS', path: '/v1/ag-ui/runs', headers: { origin, 'access-control-request-method': 'POST' } }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal((await preflight('https://rooms.example')).status, 204);
  assert.equal((await preflight('https://attacker.example')).status, 403);
});

test('AG-UI runs stream a snapshot and exactly one terminal event for a completed task', async (t) => {
  const server = makeServer({ history: [taskMessage, resultMessage] });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await post(port, input());
  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /^text\/event-stream/);
  const events = response.text.trim().split('\n\n').map((frame) => JSON.parse(frame.slice('data: '.length)));
  assert.equal(events[0].type, 'RUN_STARTED');
  assert.equal(events[1].type, 'MESSAGES_SNAPSHOT');
  assert.deepEqual(events.filter((event) => ['RUN_FINISHED', 'RUN_ERROR'].includes(event.type)).map((event) => event.type), ['RUN_FINISHED']);
  const duplicate = await post(port, input());
  assert.equal(duplicate.status, 409);
  assert.equal(JSON.parse(duplicate.text).code, 'RUN_ID_REUSED');
});

test('AG-UI runs project a bound approval challenge into one interrupt terminal event', async (t) => {
  const challenge = {
    id: 'challenge_1', endpointId: 'ep_worker', actionHash: 'a'.repeat(64), expiresAt: challengeExpiresAt, capabilities: ['filesystem/write'], status: 'pending', decisionStatus: null,
    envelope: { message_id: 'msg_action', conversation_id: threadId, context_refs: ['msg_task'], capabilities: ['filesystem/write'], body: { path: '/tmp/a' } },
  };
  let challengeReads = 0;
  const server = makeServer({ repository: { async listApprovalChallengesForConversation() { challengeReads += 1; return challengeReads === 1 ? [] : [challenge]; } } });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await post(port, input());
  const events = response.text.trim().split('\n\n').map((frame) => JSON.parse(frame.slice('data: '.length)));
  const terminal = events.filter((event) => ['RUN_FINISHED', 'RUN_ERROR'].includes(event.type));
  assert.equal(terminal.length, 1);
  assert.equal(terminal[0].outcome.type, 'interrupt');
  assert.equal(terminal[0].outcome.interrupts[0].id, 'challenge_1');
  assert.equal(new URL(terminal[0].outcome.interrupts[0].metadata.sigil.approval_url).origin, 'https://relay.example');
});

test('disconnecting an AG-UI stream emits no synthetic terminal event', async (t) => {
  const server = makeServer();
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  let streamed = '';
  await new Promise((resolve, reject) => {
    const req = http.request({ port, method: 'POST', path: '/v1/ag-ui/runs', headers: { 'content-type': 'application/json', authorization: 'Bearer test' } }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        streamed += chunk;
        if (streamed.includes('MESSAGES_SNAPSHOT')) { req.destroy(); resolve(); }
      });
      res.on('error', () => resolve());
    });
    req.on('error', () => resolve());
    req.end(JSON.stringify(input()));
    setTimeout(() => reject(new Error('SSE stream did not start')), 2000).unref();
  });
  const events = streamed.split('\n\n').filter(Boolean).map((frame) => JSON.parse(frame.slice('data: '.length)));
  assert.equal(events.some((event) => ['RUN_FINISHED', 'RUN_ERROR'].includes(event.type)), false);
});

test('AG-UI resume covers multiple interrupts, refuses pending and partial resumes, and replays concurrent retries', async (t) => {
  const challenges = ['challenge_1', 'challenge_2'].map((id, index) => ({
    id, endpointId: 'ep_worker', actionHash: 'a'.repeat(64), expiresAt: challengeExpiresAt,
    capabilities: ['filesystem/write'], status: 'pending', decisionStatus: null,
    envelope: { message_id: `msg_action_${index + 1}`, conversation_id: threadId, context_refs: ['msg_task'], capabilities: ['filesystem/write'], body: { task_id: taskId, path: `/tmp/${index + 1}` } },
  }));
  let challengeReads = 0;
  let history = [taskMessage];
  const server = makeServer({ repository: {
    async listApprovalChallengesForConversation() { challengeReads += 1; return challengeReads === 1 ? [] : challenges; },
    async listRoomMessages(_room, afterSeq) { return history.filter((row) => BigInt(row.room_seq) > BigInt(afterSeq)); },
    async listRoomMessagesBefore(_room, beforeSeq, limit) { return history.filter((row) => beforeSeq == null || BigInt(row.room_seq) < BigInt(beforeSeq)).slice(-limit); },
  } });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });

  const first = await post(port, input());
  const firstEvents = first.text.trim().split('\n\n').map((frame) => JSON.parse(frame.slice('data: '.length)));
  const interrupt = firstEvents.find((event) => event.type === 'RUN_FINISHED').outcome.interrupts;
  assert.deepEqual(interrupt.map((item) => item.id), ['challenge_1', 'challenge_2']);
  const entries = interrupt.map(({ id }) => ({ interruptId: id, status: 'resolved' }));
  const resume = (runId, resumeEntries = entries) => ({ threadId, runId, protocolVersion: '1.0', resume: resumeEntries });

  const partial = await post(port, resume('run_partial', entries.slice(0, 1)));
  assert.equal(partial.status, 200);
  assert.equal(JSON.parse(partial.text.split('\n\n').filter(Boolean).at(-1).slice('data: '.length)).code, 'INTERRUPT_COVERAGE');
  assert.equal((await post(port, input({ runId: 'run_without_resume' }))).status, 409);

  const pending = await post(port, resume('run_pending'));
  assert.equal(pending.status, 409);
  assert.equal(JSON.parse(pending.text).code, 'INTERRUPT_PENDING');

  challenges.forEach((challenge) => { challenge.status = 'consumed'; challenge.decisionStatus = 'approved'; });
  await dropPostAfterSnapshot(port, resume('run_dropped'));
  challenges.forEach((challenge) => { challenge.decisionStatus = 'consumed'; });
  const actionRows = challenges.map((challenge, index) => ({
    room_seq: String(index + 2), stream_seq: String(index + 12),
    envelope: {
      message_id: challenge.envelope.message_id, conversation_id: threadId, message_type: 'room.message',
      sender: { endpoint_id: 'ep_worker' }, body: { text: `accepted ${index + 1}` },
      signature: { value: `signed-${index + 1}` },
    },
  }));
  history = [taskMessage, ...actionRows, { ...resultMessage, room_seq: '4' }];
  const [retry1, retry2] = await Promise.all([post(port, resume('run_retry_1')), post(port, resume('run_retry_2'))]);
  for (const response of [retry1, retry2]) {
    assert.equal(response.status, 200);
    const events = response.text.trim().split('\n\n').map((frame) => JSON.parse(frame.slice('data: '.length)));
    assert.equal(events.filter((event) => event.type === 'TOOL_CALL_RESULT').length, 2);
    assert.deepEqual(events.filter((event) => event.name === 'sigil.receipt').map((event) => event.value.receipt_id), ['msg_action_1', 'msg_action_2']);
    assert.deepEqual(events.filter((event) => ['RUN_FINISHED', 'RUN_ERROR'].includes(event.type)).map((event) => event.type), ['RUN_FINISHED']);
  }
});

test('AG-UI cancellation calls the repository and reports the cancelled interrupt', async (t) => {
  const challenge = {
    id: 'challenge_cancel', endpointId: 'ep_worker', actionHash: 'a'.repeat(64), expiresAt: challengeExpiresAt,
    capabilities: ['filesystem/write'], status: 'pending', decisionStatus: null,
    envelope: { message_id: 'msg_action', conversation_id: threadId, context_refs: ['msg_task'], capabilities: ['filesystem/write'], body: { task_id: taskId, path: '/tmp/a' } },
  };
  let reads = 0;
  const cancelled = [];
  const server = makeServer({ repository: {
    async listApprovalChallengesForConversation() { reads += 1; return reads === 1 ? [] : [challenge]; },
    async cancelApprovalChallenge(args) { cancelled.push(args); challenge.status = 'cancelled'; return { status: 'cancelled' }; },
    // human_1 owns the worker endpoint that asked for the approval.
    async lookupTrustedEndpoint(endpointId) { return endpointId === 'ep_worker' ? { endpoint_id: 'ep_worker', owner_id: 'human_1', kind: 'agent' } : null; },
  } });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  await post(port, input());
  const response = await post(port, { threadId, runId: 'run_cancel', protocolVersion: '1.0', resume: [{ interruptId: challenge.id, status: 'cancelled' }] });
  const events = response.text.trim().split('\n\n').map((frame) => JSON.parse(frame.slice('data: '.length)));
  assert.deepEqual(cancelled.map(({ challengeId, endpointId }) => [challengeId, endpointId]), [[challenge.id, 'ep_worker']]);
  assert.deepEqual(events.filter((event) => ['RUN_FINISHED', 'RUN_ERROR'].includes(event.type)).map((event) => [event.type, event.code]), [['RUN_ERROR', 'APPROVAL_CANCELLED']]);
});

test('AG-UI resume ends with APPROVAL_EXPIRED when an approved decision expires before the envelope arrives', async (t) => {
  let clockMs = Date.parse('2030-01-01T00:00:00.000Z');
  const expiresAt = new Date(clockMs + 60_000).toISOString();
  const challenge = {
    id: 'challenge_wait', endpointId: 'ep_worker', actionHash: 'a'.repeat(64), expiresAt,
    capabilities: ['filesystem/write'], status: 'pending', decisionStatus: null,
    envelope: { message_id: 'msg_action', conversation_id: threadId, context_refs: ['msg_task'], capabilities: ['filesystem/write'], body: { task_id: taskId, path: '/tmp/a' } },
  };
  let reads = 0;
  const server = makeServer({
    repository: { async listApprovalChallengesForConversation() { reads += 1; return reads === 1 ? [] : [challenge]; } },
    options: { now: () => new Date(clockMs) },
  });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  await post(port, input());

  Object.assign(challenge, { status: 'consumed', decisionStatus: 'approved', decisionExpiresAt: expiresAt });
  setTimeout(() => { clockMs += 120_000; }, 100).unref();
  const response = await post(port, { threadId, runId: 'run_wait', protocolVersion: '1.0', resume: [{ interruptId: challenge.id, status: 'resolved' }] });
  assert.equal(response.status, 200);
  const events = response.text.trim().split('\n\n').map((frame) => JSON.parse(frame.slice('data: '.length)));
  assert.deepEqual(events.filter((event) => ['RUN_FINISHED', 'RUN_ERROR'].includes(event.type)).map((event) => [event.type, event.code]), [['RUN_ERROR', 'APPROVAL_EXPIRED']]);
});

test('AG-UI starts a new run once the last interrupted run has no open interrupt left', async (t) => {
  let clockMs = Date.parse('2030-01-01T00:00:00.000Z');
  const challenge = {
    id: 'challenge_stale', endpointId: 'ep_worker', actionHash: 'a'.repeat(64), expiresAt: new Date(clockMs + 60_000).toISOString(),
    capabilities: ['filesystem/write'], status: 'pending', decisionStatus: null,
    envelope: { message_id: 'msg_action', conversation_id: threadId, context_refs: ['msg_task'], capabilities: ['filesystem/write'], body: { task_id: taskId, path: '/tmp/a' } },
  };
  let reads = 0;
  let history = [taskMessage];
  const server = makeServer({
    repository: {
      async listApprovalChallengesForConversation() { reads += 1; return reads === 1 ? [] : [challenge]; },
      async listRoomMessages(_room, afterSeq) { return history.filter((row) => BigInt(row.room_seq) > BigInt(afterSeq)); },
      async listRoomMessagesBefore(_room, beforeSeq, limit) { return history.filter((row) => beforeSeq == null || BigInt(row.room_seq) < BigInt(beforeSeq)).slice(-limit); },
    },
    options: { now: () => new Date(clockMs) },
  });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  await post(port, input());
  const blocked = await post(port, input({ runId: 'run_blocked' }));
  assert.equal(blocked.status, 409);
  assert.equal(JSON.parse(blocked.text).code, 'INTERRUPT_PENDING');

  clockMs += 120_000;
  history = [taskMessage, resultMessage];
  const response = await post(port, input({ runId: 'run_after_expiry' }));
  assert.equal(response.status, 200);
  const events = response.text.trim().split('\n\n').map((frame) => JSON.parse(frame.slice('data: '.length)));
  assert.deepEqual(events.filter((event) => ['RUN_FINISHED', 'RUN_ERROR'].includes(event.type)).map((event) => event.type), ['RUN_FINISHED']);
});

test('AG-UI cancellation is refused for a member who does not own the approval', async (t) => {
  const challenge = {
    id: 'challenge_foreign', endpointId: 'ep_worker', actionHash: 'a'.repeat(64), expiresAt: challengeExpiresAt,
    capabilities: ['filesystem/write'], status: 'pending', decisionStatus: null,
    envelope: { message_id: 'msg_action', conversation_id: threadId, context_refs: ['msg_task'], capabilities: ['filesystem/write'], body: { task_id: taskId, path: '/tmp/a' } },
  };
  const cancelled = [];
  const repository = {
    async listApprovalChallengesForConversation() { return [challenge]; },
    async cancelApprovalChallenge(args) { cancelled.push(args); challenge.status = 'cancelled'; return { status: 'cancelled' }; },
    async lookupTrustedEndpoint(endpointId) { return endpointId === 'ep_worker' ? { endpoint_id: 'ep_worker', owner_id: 'human_1', kind: 'agent' } : null; },
  };
  const cancelEntry = (runId) => ({ threadId, runId, protocolVersion: '1.0', resume: [{ interruptId: challenge.id, status: 'cancelled' }] });

  // Another human in the room, and an agent endpoint with no human behind the
  // request, are both refused, and the approval stays pending. Neither owns the
  // approval, so its id answers exactly as an unknown id would (issue 372): the
  // refusal does not confirm that the approval exists.
  for (const principal of [
    { endpoint_id: 'ep_other', owner_id: 'human_2', human_id: 'human_2' },
    { endpoint_id: 'ep_other_agent', owner_id: 'human_1' },
  ]) {
    const server = makeServer({ repository, authenticate: async () => principal });
    const port = await listen(server);
    t.after(() => { server.closeAllConnections(); server.close(); });
    const response = await post(port, cancelEntry(`run_${principal.endpoint_id}`));
    const unknown = await post(port, { threadId, runId: `run_unknown_${principal.endpoint_id}`, protocolVersion: '1.0', resume: [{ interruptId: 'challenge_missing', status: 'cancelled' }] });
    assert.equal(response.status, 400);
    assert.equal(JSON.parse(response.text).code, 'INVALID_RUN_INPUT');
    assert.deepEqual([response.status, JSON.parse(response.text).code, JSON.parse(response.text).message], [unknown.status, JSON.parse(unknown.text).code, JSON.parse(unknown.text).message]);
    // Naming the task does not help: the approval is still not theirs to cancel.
    const withTask = await post(port, { ...cancelEntry(`run_task_${principal.endpoint_id}`), forwardedProps: { sigil: { task_id: taskId } } });
    assert.equal(withTask.status, 200);
    assert.deepEqual(terminalOf(parseEvents(withTask.text)), [['RUN_ERROR', 'INTERRUPT_COVERAGE']]);
  }
  assert.deepEqual(cancelled, []);
  assert.equal(challenge.status, 'pending');

  // The endpoint that asked for the approval may withdraw it.
  const requester = makeServer({ repository, authenticate: async () => ({ endpoint_id: 'ep_worker', owner_id: 'human_1' }) });
  const requesterPort = await listen(requester);
  t.after(() => { requester.closeAllConnections(); requester.close(); });
  const response = await post(requesterPort, cancelEntry('run_requester'));
  assert.equal(response.status, 200);
  assert.deepEqual(cancelled.map(({ challengeId }) => challengeId), [challenge.id]);
});

test('AG-UI resume after a relay restart covers only the open interrupts, not earlier consumed rounds', async (t) => {
  const makeChallenge = (id, round, messageId) => ({
    id, endpointId: 'ep_worker', actionHash: 'a'.repeat(64), expiresAt: challengeExpiresAt,
    capabilities: ['filesystem/write'], status: 'pending', decisionStatus: null, round,
    envelope: { message_id: messageId, conversation_id: threadId, context_refs: ['msg_task'], capabilities: ['filesystem/write'], body: { task_id: taskId, path: `/tmp/${id}` } },
  });
  // Round one was approved and consumed before the restart; round two is open.
  const earlier = Object.assign(makeChallenge('challenge_round_1', 1, 'msg_round_1'), { status: 'consumed', decisionStatus: 'consumed' });
  const open = [makeChallenge('challenge_round_2a', 2, 'msg_round_2a'), makeChallenge('challenge_round_2b', 2, 'msg_round_2b')];
  let history = [taskMessage];
  // A fresh server has no record of the last interrupted run, as after a restart.
  const server = makeServer({ repository: {
    async listApprovalChallengesForConversation() { return [earlier, ...open]; },
    async listRoomMessages(_room, afterSeq) { return history.filter((row) => BigInt(row.room_seq) > BigInt(afterSeq)); },
    async listRoomMessagesBefore(_room, beforeSeq, limit) { return history.filter((row) => beforeSeq == null || BigInt(row.room_seq) < BigInt(beforeSeq)).slice(-limit); },
  } });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const resume = (runId, ids) => ({ threadId, runId, protocolVersion: '1.0', resume: ids.map((interruptId) => ({ interruptId, status: 'resolved' })) });
  const terminal = (response) => response.text.trim().split('\n\n').map((frame) => JSON.parse(frame.slice('data: '.length)))
    .filter((event) => ['RUN_FINISHED', 'RUN_ERROR'].includes(event.type)).map((event) => [event.type, event.code ?? null]);

  // Leaving out an open interrupt still fails coverage.
  const partial = await post(port, resume('run_partial', ['challenge_round_2a']));
  assert.equal(partial.status, 200);
  assert.deepEqual(terminal(partial), [['RUN_ERROR', 'INTERRUPT_COVERAGE']]);

  // An interrupt from another task fails coverage too.
  const foreign = await post(port, resume('run_foreign', ['challenge_round_2a', 'challenge_round_2b', 'challenge_unknown']));
  assert.deepEqual(terminal(foreign), [['RUN_ERROR', 'INTERRUPT_COVERAGE']]);

  // Both open interrupts, without the consumed first round, resume the run.
  open.forEach((challenge) => { challenge.status = 'consumed'; challenge.decisionStatus = 'consumed'; });
  history = [taskMessage, ...open.map((challenge, index) => ({
    room_seq: String(index + 2), stream_seq: String(index + 12),
    envelope: { message_id: challenge.envelope.message_id, conversation_id: threadId, message_type: 'room.message', sender: { endpoint_id: 'ep_worker' }, body: { text: `accepted ${challenge.id}` }, signature: { value: `signed-${challenge.id}` } },
  })), { ...resultMessage, room_seq: '4' }];
  const resumed = await post(port, resume('run_resumed', ['challenge_round_2a', 'challenge_round_2b']));
  assert.equal(resumed.status, 200);
  assert.deepEqual(terminal(resumed), [['RUN_FINISHED', null]]);
});

const parseEvents = (text) => text.split('\n\n').filter(Boolean).map((frame) => JSON.parse(frame.slice('data: '.length)));
const terminalOf = (events) => events.filter((event) => ['RUN_FINISHED', 'RUN_ERROR'].includes(event.type)).map((event) => [event.type, event.code ?? event.outcome?.type]);
// One task.request, then `count` assignee room messages: room_seq 2 .. count + 1.
const busyRoom = (count, first = [taskMessage]) => [...first, ...Array.from({ length: count }, (_, index) => ({
  room_seq: String(first.length + 1 + index),
  envelope: { message_id: `msg_progress_${index + 1}`, conversation_id: threadId, message_type: 'room.message', sender: { endpoint_id: 'ep_worker' }, body: { text: `step ${index + 1}` } },
}))];

test('AG-UI runs accept an absent or null protocolVersion and any declared 1.x, and refuse another major version (#373)', async (t) => {
  const warnings = [];
  const server = makeServer({ history: [taskMessage, resultMessage], options: { logger: { warn: (...args) => warnings.push(args), error() {} } } });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { protocolVersion: _omitted, ...legacy } = input({ runId: 'run_legacy' });
  const cases = [
    [legacy, 200],
    [input({ runId: 'run_null', protocolVersion: null }), 200],
    [input({ runId: 'run_minor', protocolVersion: '1.3' }), 200],
    [input({ runId: 'run_patch', protocolVersion: '1.0.2' }), 200],
    [input({ runId: 'run_major_two', protocolVersion: '2.0' }), 400],
    [input({ runId: 'run_major_zero', protocolVersion: '0.9' }), 400],
  ];
  for (const [body, status] of cases) {
    const response = await post(port, body);
    assert.equal(response.status, status, `${body.runId} ${body.protocolVersion}`);
    if (status === 200) {
      const events = parseEvents(response.text);
      assert.deepEqual(events[0], { type: 'RUN_STARTED', threadId, runId: body.runId, protocolVersion: '1.0' });
    } else {
      assert.deepEqual(JSON.parse(response.text), { code: 'UNSUPPORTED_PROTOCOL_VERSION', message: 'Supported protocol major version is 1.' });
    }
  }
  assert.equal(warnings.length, 0);
  // A declaration the relay cannot read is served, with a warning.
  for (const [runId, protocolVersion] of [['run_word', 'latest'], ['run_number', 1]]) {
    const response = await post(port, input({ runId, protocolVersion }));
    assert.equal(response.status, 200, runId);
  }
  assert.equal(warnings.length, 2);
});

test('AG-UI snapshot holds the newest 500 room messages and polling starts after them (#373)', async (t) => {
  const history = busyRoom(600);
  const server = makeServer({ history });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  // The worker finishes after the run has attached.
  setTimeout(() => history.push({ ...resultMessage, room_seq: '602' }), 50).unref();
  const response = await post(port, input());
  assert.equal(response.status, 200);
  const events = parseEvents(response.text);
  const snapshot = events.find((event) => event.type === 'MESSAGES_SNAPSHOT');
  assert.equal(snapshot.messages.length, 500);
  assert.equal(snapshot.messages[0].id, 'msg_progress_101');
  assert.equal(snapshot.messages.at(-1).id, 'msg_progress_600');
  // Nothing already in the snapshot is streamed again as live progress.
  assert.deepEqual(events.filter((event) => event.type === 'TEXT_MESSAGE_START'), []);
  assert.deepEqual(terminalOf(events), [['RUN_FINISHED', 'success']]);
});

test('AG-UI runs end at once for a task.result older than the history window (#373)', async (t) => {
  const history = busyRoom(600, [taskMessage, resultMessage]);
  const server = makeServer({ history, repository: {
    async lookupTaskResult(id, room) { return id === taskId && room === threadId ? { message_id: 'msg_result', room_seq: '2' } : null; },
  } });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await post(port, input());
  const events = parseEvents(response.text);
  assert.equal(events.find((event) => event.type === 'MESSAGES_SNAPSHOT').messages.some((message) => message.id === 'msg_result'), false);
  assert.deepEqual(terminalOf(events), [['RUN_FINISHED', 'success']]);
});

test('AG-UI resume after a restart finds a task.request older than the history window (#373)', async (t) => {
  const challenge = {
    id: 'challenge_old_task', endpointId: 'ep_human', actionHash: 'a'.repeat(64), expiresAt: challengeExpiresAt,
    capabilities: ['filesystem/write'], status: 'pending', decisionStatus: null,
    // No task_id in the body: the route finds the task through context_refs.
    envelope: { message_id: 'msg_action', conversation_id: threadId, context_refs: ['msg_task'], capabilities: ['filesystem/write'], body: { path: '/tmp/a' } },
  };
  const history = busyRoom(600);
  const server = makeServer({ history, repository: {
    async listApprovalChallengesForConversation() { return [challenge]; },
    async getRoomMessage(_room, messageId) { return history.find((row) => row.envelope.message_id === messageId) ?? null; },
    async cancelApprovalChallenge() { challenge.status = 'cancelled'; return { status: 'cancelled' }; },
  } });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await post(port, { threadId, runId: 'run_resume_old', protocolVersion: '1.0', resume: [{ interruptId: challenge.id, status: 'cancelled' }] });
  assert.equal(response.status, 200);
  assert.deepEqual(terminalOf(parseEvents(response.text)), [['RUN_ERROR', 'APPROVAL_CANCELLED']]);
});

test('AG-UI runs still serve a repository without the newest-window reads, from the first 500 messages (#373)', async (t) => {
  const history = busyRoom(600);
  const server = makeServer({ history, repository: {
    listRoomMessagesBefore: undefined,
    lookupTaskResult: undefined,
    async listRoomMessages(_room, afterSeq, limit) { return history.filter((row) => BigInt(row.room_seq) > BigInt(afterSeq)).slice(0, limit); },
  } });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  history.push({ ...resultMessage, room_seq: '602' });
  const response = await post(port, input());
  assert.equal(response.status, 200);
  const events = parseEvents(response.text);
  const snapshot = events.find((event) => event.type === 'MESSAGES_SNAPSHOT');
  assert.equal(snapshot.messages.length, 500);
  assert.equal(snapshot.messages[0].id, 'msg_task');
  // The poll streams the rest in order and still ends on the task.result.
  assert.deepEqual(terminalOf(events), [['RUN_FINISHED', 'success']]);
});

test('AG-UI runs answer 503 when the task.result lookup fails, and the same runId can retry (#373)', async (t) => {
  const history = busyRoom(600, [taskMessage, resultMessage]);
  let failures = 1;
  const server = makeServer({ history, options: { logger: { warn() {}, error() {} } }, repository: {
    async lookupTaskResult() {
      if (failures-- > 0) throw new Error('database unavailable');
      return { message_id: 'msg_result', room_seq: '2' };
    },
  } });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const failed = await post(port, input({ runId: 'run_retry' }));
  assert.equal(failed.status, 503);
  assert.equal(JSON.parse(failed.text).code, 'AG_UI_UNAVAILABLE');
  const retried = await post(port, input({ runId: 'run_retry' }));
  assert.equal(retried.status, 200);
  assert.deepEqual(terminalOf(parseEvents(retried.text)), [['RUN_FINISHED', 'success']]);
});

// Issue 372: a held action's details go only to the human who would approve it.
// human_1 owns ep_worker, which asks for the approval below.
function heldActionRoom() {
  const challenge = {
    id: 'challenge_held', endpointId: 'ep_worker', actionHash: 'b'.repeat(64), expiresAt: challengeExpiresAt,
    capabilities: ['filesystem/write'], status: 'pending', decisionStatus: null,
    envelope: { message_id: 'msg_held', conversation_id: threadId, context_refs: ['msg_task'], capabilities: ['filesystem/write'], body: { task_id: taskId, path: '/srv/secret-plan.txt' } },
  };
  // Once approved, the worker's retry is the same envelope, so the accepted row
  // carries the same body that was held.
  const actionRow = { room_seq: '2', stream_seq: '12', envelope: { message_id: 'msg_held', conversation_id: threadId, message_type: 'room.message', sender: { endpoint_id: 'ep_worker' }, body: challenge.envelope.body, signature: { value: 'signed-held' } } };
  let polls = 0;
  const repository = {
    async listApprovalChallengesForConversation() { return [challenge]; },
    async listRoomMessagesBefore() { return [taskMessage]; },
    // The first poll sees the action held; on the next the worker's envelope is
    // accepted and the task finishes.
    async listRoomMessages(_room, afterSeq) {
      polls += 1;
      if (polls < 2) return [];
      Object.assign(challenge, { status: 'consumed', decisionStatus: 'consumed' });
      return [actionRow, { ...resultMessage, room_seq: '3' }].filter((row) => BigInt(row.room_seq) > BigInt(afterSeq));
    },
    async getApprovalChallengeForMessage(_room, messageId) { return messageId === 'msg_held' ? challenge : null; },
    async lookupTrustedEndpoint(endpointId) {
      if (endpointId === 'ep_worker') return { endpoint_id: 'ep_worker', owner_id: 'human_1', kind: 'agent' };
      if (endpointId === 'ep_bot') return { endpoint_id: 'ep_bot', owner_id: 'human_1', kind: 'agent' };
      if (endpointId === 'ep_other') return { endpoint_id: 'ep_other', owner_id: 'human_2', kind: 'human' };
      if (endpointId === 'ep_human') return { endpoint_id: 'ep_human', owner_id: 'human_1', kind: 'human' };
      return null;
    },
  };
  return { challenge, repository };
}

test('AG-UI gives a held action to its approver only; other members and agents keep streaming to the result (#372)', async (t) => {
  for (const principal of [
    { endpoint_id: 'ep_other', owner_id: 'human_2', human_id: 'human_2' },
    // An agent of the approver's own is still not the approver.
    { endpoint_id: 'ep_bot', owner_id: 'human_1', human_id: 'human_1' },
    { endpoint_id: 'ep_bot', owner_id: 'human_1' },
  ]) {
    const { repository } = heldActionRoom();
    const server = makeServer({ repository, authenticate: async () => principal });
    const port = await listen(server);
    t.after(() => { server.closeAllConnections(); server.close(); });
    // An open approval that is not theirs does not hold their run back.
    const response = await post(port, input({ runId: `run_${principal.endpoint_id}_${principal.human_id ?? 'agent'}` }));
    assert.equal(response.status, 200, `${principal.endpoint_id} starts a run`);
    const events = parseEvents(response.text);
    assert.deepEqual(events.filter((event) => event.toolCallId === 'msg_held').map(({ type, toolCallName }) => [type, toolCallName]), [
      ['TOOL_CALL_START', 'filesystem/write'],
      ['TOOL_CALL_END', undefined],
      ['TOOL_CALL_RESULT', undefined],
    ]);
    assert.equal(events.some((event) => event.type === 'TOOL_CALL_ARGS'), false);
    for (const secret of ['challenge_held', '/approve', 'b'.repeat(64)]) {
      assert.equal(response.text.includes(secret), false, `${principal.endpoint_id} never sees ${secret}`);
    }
    // While the action is held, its arguments stay with the approver. Once it is
    // approved and accepted it is an ordinary room message, which every member can
    // read, so the result shows its body (Chris, PR 382 review, 2026-12-09).
    const resultIndex = events.findIndex((event) => event.type === 'TOOL_CALL_RESULT');
    assert.equal(JSON.stringify(events.slice(0, resultIndex)).includes('secret-plan'), false, `${principal.endpoint_id} sees no arguments while the action is held`);
    assert.ok(events[resultIndex].content.includes('secret-plan'), 'the accepted envelope reads as it does in the room');
    assert.deepEqual(terminalOf(events), [['RUN_FINISHED', 'success']]);
    // Resuming with the approval's real id answers exactly as an unknown id would.
    const resumeWith = (interruptId, suffix) => post(port, { threadId, runId: `resume_${suffix}_${principal.endpoint_id}_${principal.human_id ?? 'agent'}`, protocolVersion: '1.0', resume: [{ interruptId, status: 'resolved' }] });
    const resumed = await resumeWith('challenge_held', 'real');
    const unknown = await resumeWith('challenge_missing', 'unknown');
    assert.equal(resumed.status, 400);
    assert.equal(JSON.parse(resumed.text).code, 'INVALID_RUN_INPUT');
    assert.deepEqual([resumed.status, JSON.parse(resumed.text)], [unknown.status, JSON.parse(unknown.text)], `${principal.endpoint_id} cannot tell a real approval id from an unknown one`);
  }
});

test('AG-UI tracks interrupted runs per approver: the approver is held back, another member is not (#372)', async (t) => {
  const { challenge, repository } = heldActionRoom();
  let challengeReads = 0;
  let caller = { endpoint_id: 'ep_human', owner_id: 'human_1', human_id: 'human_1' };
  const server = makeServer({ repository: {
    ...repository,
    async listApprovalChallengesForConversation() { challengeReads += 1; return challengeReads === 1 ? [] : [challenge]; },
    async listRoomMessages() { return []; },
  }, authenticate: async () => caller });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });

  const first = await post(port, input());
  const interrupt = parseEvents(first.text).find((event) => event.type === 'RUN_FINISHED').outcome.interrupts[0];
  assert.equal(interrupt.id, 'challenge_held');
  assert.match(interrupt.metadata.sigil.approval_url, /challenge=challenge_held/);
  assert.ok(first.text.includes('secret-plan'), 'the approver sees the arguments');

  const blocked = await post(port, input({ runId: 'run_approver_again' }));
  assert.equal(blocked.status, 409);
  assert.equal(JSON.parse(blocked.text).code, 'INTERRUPT_PENDING');

  // Another member's run on the same thread is not held back by the approver's interrupt.
  caller = { endpoint_id: 'ep_other', owner_id: 'human_2', human_id: 'human_2' };
  let bystanderStream = '';
  await new Promise((resolve, reject) => {
    const request = http.request({ port, method: 'POST', path: '/v1/ag-ui/runs', headers: { 'content-type': 'application/json', authorization: 'Bearer test' } }, (response) => {
      assert.equal(response.statusCode, 200);
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        bystanderStream += chunk;
        if (bystanderStream.includes('TOOL_CALL_END')) { request.destroy(); resolve(); }
      });
      response.on('error', () => resolve());
    });
    request.on('error', () => resolve());
    request.end(JSON.stringify(input({ runId: 'run_bystander' })));
    setTimeout(() => reject(new Error('bystander stream did not name the held action')), 3000).unref();
  });
  assert.equal(bystanderStream.includes('challenge_held'), false);
  assert.equal(bystanderStream.includes('RUN_FINISHED'), false);

  // The approver is still held back by their own open interrupt.
  caller = { endpoint_id: 'ep_human', owner_id: 'human_1', human_id: 'human_1' };
  assert.equal((await post(port, input({ runId: 'run_approver_third' }))).status, 409);
});
