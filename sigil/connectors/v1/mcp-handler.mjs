// JSON-RPC tool dispatch for the Sigil MCP server. Kept free of identity, relay and
// outbox imports so the dispatch and delegation gate load on their own.

export const TOOLS = [
  ['sigil_send_task', 'Send a signed task through Sigil.', 'sendTask'],
  ['sigil_check_inbox', 'Read authenticated Sigil inbox.', 'checkInbox'],
  ['sigil_get_result', 'Read a task result from Sigil.', 'getResult'],
  ['sigil_ack_delivery', 'Acknowledge or report an outcome for a delivered item.', 'ackDelivery'],
  ['sigil_request_approval', 'Request human approval for an action.', 'requestApproval'],
  ['sigil_resolve_context', 'Resolve an authorized integrity-checked context reference.', 'resolveContext'],
  ['sigil_list_rooms', 'List rooms visible to this endpoint.', 'listRooms'],
  ['sigil_read_room', 'Read room history after a room_seq watermark.', 'readRoom'],
  ['sigil_post_message', 'Post a signed room.message as this endpoint.', 'postMessage'],
  ['sigil_dispatch_task', 'Post a signed room task.request bound to an assignee.', 'dispatchTask'],
  ['sigil_my_mentions', 'List room messages that mention this endpoint.', 'myMentions']
];

const TOOL_SCHEMAS = Object.freeze({
  sigil_ack_delivery: {
    type: 'object',
    properties: {
      delivery_id: { type: 'string' },
      outcome: { type: 'string', enum: ['acknowledged', 'processed', 'delivery_rejected', 'rejected', 'processing_failed', 'failed'] },
      reason: { type: 'string' }
    },
    required: ['delivery_id']
  },
  sigil_read_room: { type: 'object', properties: { room_id: { type: 'string' }, after_seq: { type: 'string' }, limit: { type: 'integer', maximum: 100 } }, required: ['room_id'] },
  sigil_post_message: { type: 'object', properties: { room_id: { type: 'string' }, text: { type: 'string', maxLength: 16000 }, thread_root_id: { type: 'string' }, mentions: { type: 'array', items: { type: 'string' } }, idempotency_key: { type: 'string' } }, required: ['room_id', 'text'] },
  sigil_dispatch_task: { type: 'object', properties: { room_id: { type: 'string' }, task_id: { type: 'string' }, instruction: { type: 'string' }, assignee: { type: 'string' }, thread_root_id: { type: 'string' }, idempotency_key: { type: 'string' }, success_criteria: { type: 'array', items: { type: 'string' } }, dependencies: { type: 'array', items: { type: 'string' } }, deadline: { type: 'string' } }, required: ['room_id', 'task_id', 'instruction', 'assignee'] },
  sigil_my_mentions: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 100 } } }
});

const DELEGATION_DENIED = -32003;
const STEP_UP_REQUIRED = -32004;

function reply(id, result) { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`); }
export function error(id, code, message) { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`); }

// The token and step-up ride in params._meta, not arguments, so the model-written
// arguments cannot carry their own confirmation.
function authorizeDelegatedCall(delegation, operation, params) {
  const meta = params?._meta ?? {};
  try {
    delegation.authorize({ token: meta.sigil_delegation_token, operation, args: params?.arguments ?? {}, stepUp: meta.sigil_step_up });
    return null;
  } catch (cause) {
    if (cause.code === 'STEP_UP_REQUIRED') return [STEP_UP_REQUIRED, `${cause.message}; ask a human for a step-up confirmation via sigil_request_approval`];
    if (cause.code?.startsWith('DELEGATION_TOKEN_')) return [DELEGATION_DENIED, cause.message];
    throw cause;
  }
}

export function createMcpHandler(runtime, { delegation = null } = {}) {
  return async (message) => {
    if (message.method === 'notifications/initialized') return;
    if (message.method === 'initialize') return reply(message.id, { protocolVersion: message.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'sigil', version: '1.0.0' } });
    if (message.method === 'tools/list') return reply(message.id, { tools: TOOLS.map(([name, description]) => ({ name, description, inputSchema: TOOL_SCHEMAS[name] ?? { type: 'object', additionalProperties: true } })) });
    if (message.method === 'tools/call') {
      const tool = TOOLS.find(([name]) => name === message.params?.name);
      if (!tool) return error(message.id, -32602, 'Unknown Sigil tool');
      if (typeof runtime[tool[2]] !== 'function') return error(message.id, -32001, `${tool[2]} is unavailable for ${runtime.runtime}`);
      if (delegation) {
        const denied = authorizeDelegatedCall(delegation, tool[2], message.params);
        if (denied) return error(message.id, ...denied);
      }
      const args = message.params?.arguments ?? {};
      const input = tool[2] === 'checkInbox' ? (args.since ?? '') : tool[2] === 'getResult' ? (args.task_id ?? args) : args;
      try { return reply(message.id, { content: [{ type: 'text', text: JSON.stringify(await runtime[tool[2]](input)) }] }); }
      catch (cause) { return error(message.id, -32000, cause.message); }
    }
    if (message.id !== undefined) return error(message.id, -32601, 'Method not found');
  };
}
