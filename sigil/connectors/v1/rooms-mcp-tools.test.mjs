import test from 'node:test';
import assert from 'node:assert/strict';
import { createRoomsRuntime } from './rooms-mcp-tools.mjs';

function fakes() {
  const sent = [];
  const relay = {
    request: async (path) => {
      if (path === '/v1/rooms') return { items: [{ conversation_id: 'room_1', name: 'triage' }] };
      if (path === '/v1/mentions?limit=50') return { items: [{ conversation_id: 'room_1', message_id: 'msg_1' }] };
      throw new Error(`unexpected path ${path}`);
    },
    listRoomMessages: async (roomId, afterSeq, limit) => ({ items: [{ room_seq: '1' }], next_after_seq: '1', _args: [roomId, afterSeq, limit] }),
    sendEnvelope: async (envelope) => { sent.push(envelope); return { code: 'OK' }; },
  };
  const outbox = { queue: (envelope) => ({ envelope: { ...envelope, signature: { value: 'sig' } } }) };
  return { relay, outbox, sent };
}

test('listRooms returns relay items', async () => {
  const { relay, outbox } = fakes();
  const rooms = await createRoomsRuntime({ relay, outbox }).listRooms();
  assert.equal(rooms[0].conversation_id, 'room_1');
});

test('readRoom defaults to after_seq 0 and limit 50', async () => {
  const { relay, outbox } = fakes();
  const page = await createRoomsRuntime({ relay, outbox }).readRoom({ room_id: 'room_1' });
  assert.deepEqual(page._args, ['room_1', '0', 50]);
});

test('readRoom compact asks for the compact view and projects a full item from an older relay', async () => {
  const full = {
    room_seq: '4',
    message_id: 'msg_4',
    display_name: 'Ada',
    canonical_bytes: 'abc',
    envelope: {
      message_type: 'room.message',
      sender: { endpoint_id: 'ep_ada' },
      created_at: '2026-12-16T12:00:00.000Z',
      body: { text: 'ship it', thread_root_id: 'msg_root', mentions: ['ep_bob'] },
      signature: { value: 'sig' },
    },
  };
  const seen = [];
  const relay = {
    listRoomMessages: async (...args) => { seen.push(args); return { items: [full], next_after_seq: '4', has_more: false }; },
  };
  const page = await createRoomsRuntime({ relay, outbox: { queue() { return { envelope: {} }; } } }).readRoom({ room_id: 'room_1', after_seq: '3', limit: 10, compact: true });
  assert.deepEqual(seen[0], ['room_1', '3', 10, true]);
  assert.equal(page.next_after_seq, '4');
  assert.equal(page.has_more, false);
  assert.deepEqual(page.items, [{
    room_seq: '4',
    message_id: 'msg_4',
    message_type: 'room.message',
    sender: { endpoint_id: 'ep_ada', display_name: 'Ada' },
    text: 'ship it',
    thread_root_id: 'msg_root',
    mentions: ['ep_bob'],
    created_at: '2026-12-16T12:00:00.000Z',
  }]);
  assert.equal(JSON.stringify(page.items[0]).includes('canonical_bytes'), false);
  assert.equal(JSON.stringify(page.items[0]).includes('signature'), false);
});

test('readRoom compact keeps an item the relay already compacted', async () => {
  const compact = { room_seq: '1', message_id: 'msg_1', message_type: 'room.message', sender: { endpoint_id: 'ep_ada' }, text: 'hi', mentions: [], created_at: '2026-12-16T12:00:00.000Z' };
  const relay = { listRoomMessages: async () => ({ items: [compact], next_after_seq: '1' }) };
  const page = await createRoomsRuntime({ relay, outbox: { queue() { return { envelope: {} }; } } }).readRoom({ room_id: 'room_1', compact: true });
  assert.deepEqual(page.items, [compact]);
});

test('readRoom rejects a non-boolean compact flag', async () => {
  const { relay, outbox } = fakes();
  await assert.rejects(createRoomsRuntime({ relay, outbox }).readRoom({ room_id: 'room_1', compact: 'yes' }), { code: 'INVALID_REQUEST' });
});

test('postMessage sends a signed room.message broadcast with a stable idempotency key', async () => {
  const { relay, outbox, sent } = fakes();
  const runtime = createRoomsRuntime({ relay, outbox, now: () => new Date('2026-10-09T12:00:00Z') });
  await runtime.postMessage({ room_id: 'room_1', text: 'hello', mentions: ['ep_codex'], idempotency_key: 'k1' });
  const envelope = sent[0];
  assert.equal(envelope.message_type, 'room.message');
  assert.equal(envelope.conversation_id, 'room_1');
  assert.deepEqual(envelope.broadcast_scope, { conversation_id: 'room_1' });
  assert.deepEqual(envelope.body, { text: 'hello', thread_root_id: null, mentions: ['ep_codex'] });
  assert.equal(envelope.idempotency_key, 'mcp_post_k1');
  assert.equal(envelope.signature.value, 'sig');
});

test('postMessage rejects empty text and text over 16000 characters', async () => {
  const { relay, outbox } = fakes();
  const runtime = createRoomsRuntime({ relay, outbox });
  await assert.rejects(runtime.postMessage({ room_id: 'room_1', text: '  ' }), { code: 'INVALID_REQUEST' });
  await assert.rejects(runtime.postMessage({ room_id: 'room_1', text: 'x'.repeat(16001) }), { code: 'INVALID_REQUEST' });
});

test('dispatchTask sends a signed task.request broadcast bound to an assignee', async () => {
  const { relay, outbox, sent } = fakes();
  const runtime = createRoomsRuntime({ relay, outbox, now: () => new Date('2026-10-09T12:00:00Z') });
  await runtime.dispatchTask({
    room_id: 'room_1',
    task_id: 'task_1',
    instruction: 'review the diff',
    assignee: 'ep_codex',
    idempotency_key: 'k1',
    success_criteria: ['diff reviewed'],
  });
  const envelope = sent[0];
  assert.equal(envelope.message_type, 'task.request');
  assert.equal(envelope.conversation_id, 'room_1');
  assert.deepEqual(envelope.broadcast_scope, { conversation_id: 'room_1' });
  assert.deepEqual(envelope.body, {
    task_id: 'task_1',
    instruction: 'review the diff',
    assignee: 'ep_codex',
    thread_root_id: null,
    success_criteria: ['diff reviewed'],
  });
  assert.equal(envelope.idempotency_key, 'mcp_task_k1');
  assert.equal(envelope.signature.value, 'sig');
});

test('dispatchTask rejects a room task with no assignee', async () => {
  const { relay, outbox } = fakes();
  const runtime = createRoomsRuntime({ relay, outbox });
  await assert.rejects(runtime.dispatchTask({ room_id: 'room_1', task_id: 'task_1', instruction: 'review the diff' }), { code: 'INVALID_REQUEST' });
  await assert.rejects(runtime.dispatchTask({ room_id: 'room_1', task_id: 'task_1', instruction: '  ', assignee: 'ep_codex' }), { code: 'INVALID_REQUEST' });
});

test('myMentions returns mention items for the caller', async () => {
  const { relay, outbox } = fakes();
  const items = await createRoomsRuntime({ relay, outbox }).myMentions();
  assert.deepEqual(items, [{ conversation_id: 'room_1', message_id: 'msg_1' }]);
});

test('myMentions rejects a limit outside 1 to 100', async () => {
  const { relay, outbox } = fakes();
  const runtime = createRoomsRuntime({ relay, outbox });
  await assert.rejects(runtime.myMentions({ limit: 0 }), { code: 'INVALID_REQUEST' });
  await assert.rejects(runtime.myMentions({ limit: 101 }), { code: 'INVALID_REQUEST' });
});
