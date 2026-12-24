// Read side of the reply ingress, for a room bot that lives outside this host
// and is woken by an id-only notification (the email bridge):
//   GET /v1/rooms/{room_id}/invocations/{invocation_id}          state
//   GET /v1/rooms/{room_id}/invocations/{invocation_id}/thread   context
//
// The credential is the bot's own reply token, so a read is scoped the way a
// reply is: active rostered bot, active endpoint, current room member, and an
// invocation of that endpoint. Message text is returned only while the
// invocation runs. There is no room list, no paging and no way to name another
// thread. Every answered call writes one room.floor_warden_read audit row.
// No error body, audit row or log line here carries the token or message text.
import { attachmentField, attachmentRefs } from '../../bridges/v1/attachment-refs.mjs';
import { THREAD_LIMIT, clipThreadText } from '../../bridges/v1/floor-warden-payload.mjs';

export const READ_VIEWS = Object.freeze({ STATE: 'state', THREAD: 'thread' });
const AUDIT_ID_MAX = 128;
// The stored row also holds subject_human_id and delivery_id. They stay here.
const INVOCATION_FIELDS = ['invocation_id', 'room_id', 'endpoint_id', 'trigger_message_id', 'thread_root_id', 'decided_by', 'status', 'reason', 'reply_message_id', 'created_at', 'started_at', 'finished_at'];

const fail = (status, code, message) => ({ status, body: { code, message, details: {} } });

function messageView(row, memberOf, { clip = true } = {}) {
  const body = row.envelope?.body ?? {};
  // A task.request trigger carries its ask in body.instruction.
  const text = [body.text, body.instruction].find((value) => typeof value === 'string') ?? '';
  const shown = clip ? clipThreadText(text) : text;
  const endpointId = row.envelope?.sender?.endpoint_id ?? null;
  const member = memberOf.get(endpointId);
  return {
    message_id: row.message_id,
    room_seq: Number(row.room_seq),
    // Only agent members have a response_mode. null: no longer a member.
    sender: { endpoint_id: endpointId, kind: member ? (member.response_mode === null ? 'human' : 'agent') : null, display_name: row.display_name ?? endpointId },
    text: shown,
    text_truncated: shown.length < text.length,
    created_at: row.envelope?.created_at ?? null,
    ...attachmentField(attachmentRefs(body)),
  };
}

async function readThread({ repository, room, invocation }) {
  const roomId = room.conversation_id;
  const { trigger_message_id: triggerId, thread_root_id: rootId } = invocation;
  // Three spare rows: the root, the trigger, and one that shows there are more.
  const [members, trigger, root, recent] = await Promise.all([
    repository.listRoomMembers(roomId),
    repository.lookupRoomMessage(roomId, triggerId),
    rootId === triggerId ? null : repository.lookupRoomMessage(roomId, rootId),
    repository.listThreadMessages(roomId, rootId, THREAD_LIMIT + 3),
  ]);
  const memberOf = new Map(members.map((member) => [member.endpoint_id, member]));
  const others = recent.filter((row) => row.message_id !== triggerId && row.message_id !== rootId);
  return {
    room: { id: roomId, name: room.name },
    trigger: trigger && messageView(trigger, memberOf, { clip: false }),
    thread_root: root && messageView(root, memberOf),
    messages: others.slice(-THREAD_LIMIT).map((row) => messageView(row, memberOf)),
    messages_truncated: others.length > THREAD_LIMIT,
    untrusted_fields: ['room.name', 'invocation.reason', 'trigger.text', 'thread_root.text', 'messages[].text', '*.sender.display_name'],
  };
}

// `facts` names what the audit row may claim, filled in as each check passes.
async function runRead({ roomId, invocationId, view, botId, repository }, facts) {
  // The global fallback token names no bot, so it has nothing to scope a read to.
  if (!botId) return fail(401, 'UNAUTHENTICATED', 'Authentication required');
  const bot = await repository.lookupFloorWardenBot(botId);
  if (!bot || bot.status !== 'active') return fail(403, 'BOT_NOT_ON_ROSTER', 'The token bot is not an active rostered bot');
  facts.endpointId = bot.endpoint_id;
  if ((await repository.lookupTrustedEndpoint(bot.endpoint_id))?.status !== 'active') return fail(403, 'ENDPOINT_REVOKED', 'The bot endpoint is not active');

  // One answer for a missing room and for a room the bot is not in, and one for
  // a missing invocation and another agent's, so a token cannot probe either.
  const room = await repository.lookupRoom(roomId);
  if (!room || !(await repository.lookupRoomMember(roomId, bot.endpoint_id))) return fail(404, 'ROOM_NOT_FOUND', 'Room not found');
  facts.roomId = roomId;
  const row = await repository.lookupRoomInvocation(roomId, invocationId);
  if (!row || row.endpoint_id !== bot.endpoint_id) return fail(404, 'INVOCATION_NOT_FOUND', 'Invocation not found');
  if (view === READ_VIEWS.THREAD && row.status !== 'running') return fail(403, 'ROOM_NOT_INVOKED', 'The invocation is not running');

  const invocation = Object.fromEntries(INVOCATION_FIELDS.map((field) => [field, row[field] ?? null]));
  const used = await repository.lookupAgentTurns(roomId, row.thread_root_id);
  const limits = { max_agent_turns: room.max_agent_turns, agent_turns_left: Math.max(0, room.max_agent_turns - used) };
  const thread = view === READ_VIEWS.THREAD ? await readThread({ repository, room, invocation: row }) : {};
  return { status: 200, body: { invocation, limits, ...thread } };
}

export function createFloorWardenReadHandler({ repository }) {
  return async function handleFloorWardenRead(ctx) {
    const facts = { endpointId: null, roomId: null };
    const audit = (outcome, reason, status) => repository.recordAuditEvent({
      eventType: 'room.floor_warden_read', subjectId: ctx.botId ?? 'unknown', endpointId: facts.endpointId, conversationId: facts.roomId,
      objectType: 'room_invocation', objectId: ctx.invocationId.slice(0, AUDIT_ID_MAX), outcome, reason,
      payload: { request_id: ctx.requestId ?? null, view: ctx.view, status }, now: ctx.now,
    });
    let result;
    try {
      result = await runRead({ ...ctx, repository }, facts);
    } catch (error) {
      // The gate answers a throw with 503. A failing audit must not mask it.
      await audit('refused', 'DATABASE_UNAVAILABLE', 503).catch(() => {});
      throw error;
    }
    const ok = result.status === 200;
    await audit(ok ? 'accepted' : 'refused', ok ? null : result.body.code, result.status);
    return result;
  };
}
