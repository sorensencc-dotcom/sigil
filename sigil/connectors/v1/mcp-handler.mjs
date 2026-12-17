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
  ['sigil_read_room', 'Read room history after a room_seq watermark. Set compact to true for text and ids only. Signature checks need the default full history.', 'readRoom'],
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
  sigil_read_room: { type: 'object', properties: { room_id: { type: 'string' }, after_seq: { type: 'string' }, limit: { type: 'integer', maximum: 100 }, compact: { type: 'boolean' } }, required: ['room_id'] },
  sigil_post_message: { type: 'object', properties: { room_id: { type: 'string' }, text: { type: 'string', maxLength: 16000 }, thread_root_id: { type: 'string' }, mentions: { type: 'array', items: { type: 'string' } }, idempotency_key: { type: 'string' } }, required: ['room_id', 'text'] },
  sigil_dispatch_task: { type: 'object', properties: { room_id: { type: 'string' }, task_id: { type: 'string' }, instruction: { type: 'string' }, assignee: { type: 'string' }, thread_root_id: { type: 'string' }, idempotency_key: { type: 'string' }, success_criteria: { type: 'array', items: { type: 'string' } }, dependencies: { type: 'array', items: { type: 'string' } }, deadline: { type: 'string' } }, required: ['room_id', 'task_id', 'instruction', 'assignee'] },
  sigil_my_mentions: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 100 } } }
});

const DELEGATION_DENIED = -32003;
const STEP_UP_REQUIRED = -32004;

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

// Returns the JSON-RPC response object for a message, or undefined for a
// notification. Transport-free: stdio writes the result to stdout, the rooms
// HTTP server returns it as the response body. `tools` narrows the list.
export function createMcpDispatcher(runtime, { delegation = null, tools = TOOLS, annotations = {}, serverInfo = { name: 'sigil', version: '1.0.0' } } = {}) {
  const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  return async (message) => {
    if (message?.method === 'notifications/initialized') return undefined;
    if (message?.method === 'initialize') return ok(message.id, { protocolVersion: message.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo });
    if (message?.method === 'ping') return ok(message.id, {});
    if (message?.method === 'tools/list') {
      return ok(message.id, { tools: tools.map(([name, description]) => ({ name, description, inputSchema: TOOL_SCHEMAS[name] ?? { type: 'object', additionalProperties: true }, ...(annotations[name] ? { annotations: annotations[name] } : {}) })) });
    }
    if (message?.method === 'tools/call') {
      const tool = tools.find(([name]) => name === message.params?.name);
      if (!tool) return fail(message.id, -32602, 'Unknown Sigil tool');
      if (typeof runtime[tool[2]] !== 'function') return fail(message.id, -32001, `${tool[2]} is unavailable for ${runtime.runtime}`);
      if (delegation) {
        const denied = authorizeDelegatedCall(delegation, tool[2], message.params);
        if (denied) return fail(message.id, ...denied);
      }
      const args = message.params?.arguments ?? {};
      const input = tool[2] === 'checkInbox' ? (args.since ?? '') : tool[2] === 'getResult' ? (args.task_id ?? args) : args;
      try { return ok(message.id, { content: [{ type: 'text', text: JSON.stringify(await runtime[tool[2]](input)) }] }); }
      catch (cause) { return fail(message.id, -32000, cause.message); }
    }
    if (message?.id !== undefined) return fail(message.id, -32601, 'Method not found');
    return undefined;
  };
}

export function createMcpHandler(runtime, options = {}) {
  const dispatch = createMcpDispatcher(runtime, options);
  return async (message) => {
    const response = await dispatch(message);
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  };
}
