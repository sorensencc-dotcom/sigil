import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const api = JSON.parse(fs.readFileSync(new URL('./relay-api.json', import.meta.url)));

test('relay API has one canonical inbox cursor contract', () => {
  const inbox = api.routes.find((route) => route.path.startsWith('/v1/inbox'));
  assert.equal(inbox.path, '/v1/inbox?since=<cursor>');
});

test('relay API exposes processing failure reporting', () => {
  const route = api.routes.find((item) => item.path.endsWith('/processing'));
  assert.equal(route.method, 'POST');
  assert.equal(route.success, 204);
  assert.ok(route.errors.includes('DELIVERY_UNAVAILABLE'));
  assert.ok(route.errors.includes('INVALID_STATE_TRANSITION'));
});

test('route error lists cover implementation outcomes', () => {
  const endpoints = api.routes.find((route) => route.path === '/v1/endpoints');
  assert.ok(endpoints.errors.includes('ROUTE_NOT_AUTHORIZED'));
  assert.ok(endpoints.errors.includes('DUPLICATE_MESSAGE'));
});

test('envelope acceptance is durable async acceptance', () => {
  const route = api.routes.find((item) => item.path === '/v1/envelopes');
  assert.equal(route.success, 202);
  assert.ok(route.errors.includes('DUPLICATE_MESSAGE'));
  assert.ok(route.errors.includes('INVALID_SIGNATURE'));
  assert.ok(route.errors.includes('UNKNOWN_ENDPOINT'));
  assert.ok(route.errors.includes('ENDPOINT_REVOKED'));
});

test('envelope acceptance declares the duplicate-task_id conflict', () => {
  const route = api.routes.find((item) => item.path === '/v1/envelopes');
  assert.ok(route.errors.includes('DUPLICATE_TASK_ID'));
});

test('error responses have stable machine-readable shape', () => {
  assert.deepEqual(api.error_response.required, ['request_id', 'code', 'message']);
  assert.equal(api.error_response.details, 'object');
});

test('every rooms route declares DATABASE_UNAVAILABLE and every room error code is a contract error', () => {
  const states = JSON.parse(fs.readFileSync(new URL('./errors-and-states.json', import.meta.url)));
  const rooms = api.routes.filter((route) => route.path === '/v1/rooms' || route.path.startsWith('/v1/rooms/'));
  assert.equal(rooms.length, 29);
  for (const route of rooms) {
    // ws-ticket is served before the repository check and never touches the database.
    if (route.path === '/v1/rooms/ws-ticket') continue;
    assert.ok(route.errors.includes('DATABASE_UNAVAILABLE'), `${route.method} ${route.path}`);
  }
  for (const code of ['ROOM_NOT_FOUND', 'ROOM_NAME_TAKEN', 'ROOM_MEMBER_EXISTS', 'ROOM_MEMBER_NOT_FOUND', 'HUMAN_CONTEXT_REQUIRED', 'INVOCATION_NOT_FOUND', 'INVALID_REQUEST', 'ROUTE_NOT_AUTHORIZED']) {
    assert.ok(states.errors.includes(code), code);
  }
});

test('POST /v1/envelopes declares ROOM_NOT_INVOKED and it is a contract error', () => {
  const states = JSON.parse(fs.readFileSync(new URL('./errors-and-states.json', import.meta.url)));
  const route = api.routes.find((item) => item.method === 'POST' && item.path === '/v1/envelopes');
  assert.ok(route.errors.includes('ROOM_NOT_INVOKED'));
  assert.ok(states.errors.includes('ROOM_NOT_INVOKED'));
});

test('room history items carry the stored signed bytes', () => {
  const route = api.routes.find((item) => item.path.startsWith('/v1/rooms/{room_id}/messages'));
  assert.deepEqual(route.item_fields, ['room_seq', 'message_id', 'canonical_bytes', 'envelope']);
});

test('relay-api lists the router invocations route and room.event type', () => {
  const route = api.routes.find((r) => r.method === 'POST' && r.path === '/v1/rooms/{room_id}/invocations')
    ?? api.endpoints?.find((r) => r.method === 'POST' && r.path === '/v1/rooms/{room_id}/invocations');
  assert.ok(route, 'route listed');
  assert.ok(route.errors.includes('ROOM_EVENTS_UNAVAILABLE'));
});

test('relay-api lists the phase 4a browser routes and the room.updated frame', () => {
  const ticket = api.routes.find((r) => r.method === 'POST' && r.path === '/v1/rooms/ws-ticket');
  assert.ok(ticket, 'ws-ticket listed');
  assert.equal(ticket.success, 200);
  for (const code of ['HUMAN_CONTEXT_REQUIRED', 'TICKET_CAP', 'TICKETS_UNAVAILABLE']) assert.ok(ticket.errors.includes(code), code);
  assert.deepEqual(ticket.response_fields, ['code', 'ticket', 'expires_at']);
  assert.equal(ticket.response_headers['cache-control'], 'no-store');

  const send = api.routes.find((r) => r.method === 'POST' && r.path === '/v1/rooms/{room_id}/messages');
  assert.ok(send, 'send listed');
  assert.deepEqual(send.success, [200, 201]);
  assert.deepEqual(send.response_fields, ['code', 'message_id', 'room_seq']);
  for (const code of ['ROOM_NOT_FOUND', 'ROOM_SEND_UNAVAILABLE', 'INVALID_REQUEST', 'HUMAN_CONTEXT_REQUIRED']) assert.ok(send.errors.includes(code), code);

  const ack = api.routes.find((r) => r.method === 'POST' && r.path === '/v1/rooms/{room_id}/ack');
  assert.ok(ack, 'ack listed');
  assert.equal(ack.success, 200);
  assert.deepEqual(ack.request_fields, ['up_to_room_seq']);
  assert.deepEqual(ack.response_fields, ['code', 'acknowledged']);
  assert.ok(ack.errors.includes('ROOM_NOT_FOUND'));
  assert.ok(ack.errors.includes('INVALID_REQUEST'));

  const frame = api.stream_frames.find((f) => f.type === 'room.updated');
  assert.ok(frame, 'room.updated listed');
  assert.deepEqual(frame.fields, ['type', 'room_id', 'room_seq', 'changed']);
  assert.deepEqual(frame.optional_fields, ['room_seq']);
  assert.deepEqual(frame.changed_values, ['messages', 'members', 'room', 'join_requests', 'approvals']);

  const states = JSON.parse(fs.readFileSync(new URL('./errors-and-states.json', import.meta.url)));
  for (const code of ['TICKET_CAP', 'TICKETS_UNAVAILABLE', 'ROOM_SEND_UNAVAILABLE', 'NO_SIGNING_KEY']) assert.ok(states.errors.includes(code), code);
});

test('relay API lists the rename route and the room frame value', () => {
  const route = api.routes.find((item) => item.path === '/v1/rooms/{room_id}/rename');
  assert.equal(route.method, 'POST');
  assert.equal(route.success, 200);
  assert.deepEqual(route.request_fields, ['name']);
  assert.deepEqual(route.response_fields, ['code', 'room']);
  for (const code of ['HUMAN_CONTEXT_REQUIRED', 'ROUTE_NOT_AUTHORIZED', 'INVALID_REQUEST', 'ROOM_NAME_TAKEN', 'ROOM_NOT_FOUND']) assert.ok(route.errors.includes(code), code);
  const frame = api.stream_frames.find((item) => item.type === 'room.updated');
  assert.deepEqual(frame.changed_values, ['messages', 'members', 'room', 'join_requests', 'approvals']);
});

test('relay API lists the Floor Warden reply route with its spec codes', () => {
  const route = api.routes.find((item) => item.method === 'POST' && item.path === '/v1/rooms/{room_id}/replies');
  assert.ok(route, 'reply route listed');
  assert.equal(route.success, 202);
  assert.deepEqual(route.request_fields, ['room_id', 'target_bot_id', 'sender', 'in_reply_to', 'text', 'idempotency_key']);
  assert.deepEqual(route.response_fields, ['request_id', 'message_id', 'room_seq', 'duplicate']);
  for (const code of [
    'NOT_FOUND', 'UNAUTHENTICATED', 'ROUTE_NOT_AUTHORIZED', 'INVALID_REQUEST', 'BOT_NOT_ON_ROSTER', 'ROOM_NOT_FOUND', 'BOT_NOT_A_MEMBER',
    'MESSAGE_NOT_FOUND', 'ROOM_NOT_INVOKED', 'BOT_SIGNING_UNAVAILABLE', 'ENDPOINT_REVOKED', 'FLOOR_WARDEN_UNAVAILABLE', 'INTERNAL', 'DATABASE_UNAVAILABLE',
  ]) assert.ok(route.errors.includes(code), code);
  assert.match(route.notes, /reply token/);
  assert.match(route.notes, /passes the reply-token gate writes a room\.floor_warden_reply/);
  const states = JSON.parse(fs.readFileSync(new URL('./errors-and-states.json', import.meta.url)));
  for (const code of ['BOT_NOT_ON_ROSTER', 'BOT_NOT_A_MEMBER', 'BOT_SIGNING_UNAVAILABLE', 'FLOOR_WARDEN_UNAVAILABLE', 'MESSAGE_NOT_FOUND', 'ROOM_NOT_INVOKED']) {
    assert.ok(states.errors.includes(code), code);
  }
});

test('relay API lists the two bot read routes of the reply ingress', () => {
  const read = api.routes.find((item) => item.method === 'GET' && item.path === '/v1/rooms/{room_id}/invocations/{invocation_id}');
  const thread = api.routes.find((item) => item.method === 'GET' && item.path === '/v1/rooms/{room_id}/invocations/{invocation_id}/thread');
  assert.ok(read, 'invocation read listed');
  assert.ok(thread, 'thread read listed');
  assert.deepEqual(read.response_fields, ['request_id', 'invocation', 'limits']);
  assert.deepEqual(thread.response_fields, ['request_id', 'invocation', 'limits', 'room', 'trigger', 'thread_root', 'messages', 'messages_truncated', 'untrusted_fields']);
  for (const route of [read, thread]) {
    assert.equal(route.success, 200);
    for (const code of ['NOT_FOUND', 'UNAUTHENTICATED', 'INVALID_REQUEST', 'BOT_NOT_ON_ROSTER', 'ENDPOINT_REVOKED', 'ROOM_NOT_FOUND', 'INVOCATION_NOT_FOUND', 'RATE_LIMITED', 'DATABASE_UNAVAILABLE']) assert.ok(route.errors.includes(code), code);
    assert.match(route.notes, /Reply ingress only/);
  }
  assert.ok(thread.errors.includes('ROOM_NOT_INVOKED'));
  assert.ok(!read.errors.includes('ROOM_NOT_INVOKED'));
});

test('relay API lists the Continue route', () => {
  const route = api.routes.find((item) => item.method === 'POST' && item.path === '/v1/rooms/{room_id}/continue');
  assert.ok(route, 'continue route listed');
  assert.deepEqual(route.success, [200, 201]);
  assert.deepEqual(route.request_fields, ['thread_root_id', 'idempotency_key']);
  assert.deepEqual(route.response_fields, ['code', 'message_id', 'room_seq']);
  for (const code of ['HUMAN_CONTEXT_REQUIRED', 'NO_OPERATOR_IDENTITY', 'INVALID_REQUEST', 'ROOM_NOT_FOUND', 'NOTHING_TO_CONTINUE']) assert.ok(route.errors.includes(code), code);
  const states = JSON.parse(fs.readFileSync(new URL('./errors-and-states.json', import.meta.url)));
  for (const code of ['NOTHING_TO_CONTINUE', 'NO_OPERATOR_IDENTITY']) assert.ok(states.errors.includes(code), code);
});

test('relay API lists the response-mode route', () => {
  const route = api.routes.find((item) => item.path === '/v1/rooms/{room_id}/members/{endpoint_id}/response-mode');
  assert.equal(route.method, 'POST');
  assert.equal(route.success, 200);
  assert.deepEqual(route.request_fields, ['response_mode']);
  assert.deepEqual(route.response_fields, ['code', 'member']);
  for (const code of ['HUMAN_CONTEXT_REQUIRED', 'ROUTE_NOT_AUTHORIZED', 'INVALID_REQUEST', 'ROOM_MEMBER_NOT_FOUND', 'ROOM_NOT_FOUND']) assert.ok(route.errors.includes(code), code);
});

test('every route error code is a contract error', () => {
  const states = JSON.parse(fs.readFileSync(new URL('./errors-and-states.json', import.meta.url)));
  const listed = new Set(states.errors);
  const missing = [...new Set(api.routes.flatMap((route) => route.errors ?? []))].filter((code) => !listed.has(code));
  assert.deepEqual(missing, []);
});

test('POST /v1/rooms/{room_id}/messages declares NO_OPERATOR_IDENTITY and ROOM_SEND_UNAVAILABLE', () => {
  const route = api.routes.find((item) => item.method === 'POST' && item.path === '/v1/rooms/{room_id}/messages');
  assert.ok(route.errors.includes('NO_OPERATOR_IDENTITY'));
  assert.ok(route.errors.includes('ROOM_SEND_UNAVAILABLE'));
});

test('relay API response-mode notes list report_only among response modes', () => {
  const route = api.routes.find((item) => item.path === '/v1/rooms/{room_id}/members/{endpoint_id}/response-mode');
  assert.ok(route, 'response-mode route missing');
  for (const mode of ['joins', 'mentions_only', 'router', 'report_only']) {
    assert.match(route.notes, new RegExp(mode));
  }
});


test('relay API lists the join request queue routes (#272)', () => {
  const states = JSON.parse(fs.readFileSync(new URL('./errors-and-states.json', import.meta.url)));
  const accept = api.routes.find((r) => r.method === 'POST' && r.path === '/v1/rooms/{room_id}/join-requests/{request_id}/accept');
  assert.deepEqual(accept.request_fields, ['role']);
  for (const code of ['JOIN_REQUEST_NOT_FOUND', 'JOIN_REQUEST_DECIDED', 'JOIN_REQUEST_EXPIRED', 'REQUESTER_INACTIVE']) {
    assert.ok(accept.errors.includes(code), code);
    assert.ok(states.errors.includes(code), code);
  }
  const mint = api.routes.find((r) => r.method === 'POST' && r.path === '/v1/rooms/{room_id}/invites');
  assert.deepEqual(mint.request_fields, ['name', 'role', 'admission', 'ttl_hours']);
  assert.ok(api.routes.some((r) => r.method === 'GET' && r.path === '/v1/join-requests'));
  assert.ok(api.routes.some((r) => r.method === 'POST' && r.path === '/v1/join-requests/{request_id}/withdraw'));
});

test('relay API lists the room approvals route with the approver-only fields', () => {
  const route = api.routes.find((item) => item.method === 'GET' && item.path === '/v1/rooms/{room_id}/approvals');
  assert.ok(route, 'approvals route listed');
  assert.deepEqual(route.response_fields, ['code', 'items']);
  assert.ok(route.errors.includes('DATABASE_UNAVAILABLE'));
  assert.deepEqual(route.item_fields, ['message_id', 'sender_endpoint_id', 'sender_name', 'capabilities', 'created_at', 'expires_at', 'approver_name', 'challenge_id', 'approval_url']);
  assert.ok(route.errors.includes('ROOM_NOT_FOUND'));
});

test('relay API lists the room attachment upload and read routes, and the send route takes attachments (#276)', () => {
  const upload = api.routes.find((item) => item.method === 'POST' && item.path === '/v1/rooms/{room_id}/attachments');
  assert.ok(upload, 'upload route listed');
  assert.equal(upload.success, 201);
  assert.deepEqual(upload.response_fields, ['code', 'attachment_id', 'media_type', 'bytes', 'sha256']);
  for (const code of ['ATTACHMENT_EMPTY', 'ATTACHMENT_TOO_LARGE', 'ATTACHMENT_TYPE_UNSUPPORTED', 'ROOM_ATTACHMENTS_FULL', 'HUMAN_CONTEXT_REQUIRED', 'ROOM_NOT_FOUND']) assert.ok(upload.errors.includes(code), code);
  const read = api.routes.find((item) => item.method === 'GET' && item.path === '/v1/rooms/{room_id}/attachments/{attachment_id}');
  assert.ok(read, 'read route listed');
  assert.ok(read.errors.includes('ATTACHMENT_NOT_FOUND'));
  const messages = api.routes.find((item) => item.method === 'POST' && item.path === '/v1/rooms/{room_id}/messages');
  assert.ok(messages.request_fields.includes('attachments'));
  assert.ok(messages.errors.includes('ATTACHMENT_NOT_FOUND'));
});

test('relay API lists the approver-only approval challenge route', () => {
  const route = api.routes.find((item) => item.method === 'GET' && item.path === '/v1/rooms/{room_id}/approvals/{message_id}/challenge');
  assert.ok(route, 'challenge route listed');
  assert.deepEqual(route.response_fields, ['code', 'challenge_id', 'webauthn_challenge', 'rp_id', 'expires_at']);
  for (const code of ['UNAUTHENTICATED', 'ROOM_NOT_FOUND', 'APPROVAL_NOT_FOUND', 'APPROVAL_AMBIGUOUS', 'METHOD_NOT_ALLOWED', 'DATABASE_UNAVAILABLE']) assert.ok(route.errors.includes(code), code);
});
