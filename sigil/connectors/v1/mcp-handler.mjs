// JSON-RPC tool dispatch for the Sigil MCP server. Kept free of identity, relay and
// outbox imports so the dispatch and delegation gate load on their own.

import { capabilityForOperation } from './capability-policy.mjs';

export const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;

const SECRET_KEY_PATTERN = /^(?:api_?key|secret|token|password|passwd|private_?key|bearer|authorization|auth_token|relay_token|sigil_delegation_token|sigil_step_up)$/i;

// Version of the advertised tool definitions, sent as serverInfo.version. Bump it
// with any change to a tool name, description, schema or annotation, and update
// mcp-tool-definitions.golden.json with it: a test pins the two together.
export const MCP_TOOL_DEFINITIONS_VERSION = '2.0.0';

// Always recurses, even into an already frozen object, because Object.freeze is
// shallow and a frozen schema can still hold mutable properties.
export function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
}

export const TOOL_DEFS = deepFreeze([
  {
    name: 'send_task',
    operation: 'sendTask',
    toolset: 'tasks',
    readOnly: false,
    description: 'Send a signed direct task envelope to the connector relay. Use dispatch_task instead for room-scoped tasks.',
    annotations: Object.freeze({ title: 'Send task', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }),
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        envelope: { type: 'object' },
      },
      required: ['envelope'],
      additionalProperties: false,
    }),
  },
  {
    name: 'check_inbox',
    operation: 'checkInbox',
    toolset: 'tasks',
    readOnly: true,
    description: 'Poll authenticated inbox for new deliveries since a cursor (default: beginning). Use get_result for a known task_id.',
    annotations: Object.freeze({ title: 'Check inbox', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        since: { type: 'string' },
      },
      additionalProperties: false,
    }),
  },
  {
    name: 'get_result',
    operation: 'getResult',
    toolset: 'tasks',
    readOnly: true,
    description: 'Fetch the stored result for a specific task_id. Use check_inbox to poll for new deliveries.',
    annotations: Object.freeze({ title: 'Get result', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        task_id: { type: 'string', minLength: 1 },
      },
      required: ['task_id'],
      additionalProperties: false,
    }),
  },
  {
    name: 'ack_delivery',
    operation: 'ackDelivery',
    toolset: 'tasks',
    readOnly: false,
    description: 'Acknowledge or report an outcome for a delivered item (default outcome: acknowledged).',
    annotations: Object.freeze({ title: 'Ack delivery', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        delivery_id: { type: 'string', minLength: 1 },
        outcome: { type: 'string', enum: ['acknowledged', 'processed', 'delivery_rejected', 'rejected', 'processing_failed', 'failed'] },
        reason: { type: 'string' },
      },
      required: ['delivery_id'],
      additionalProperties: false,
    }),
  },
  {
    name: 'request_approval',
    operation: 'requestApproval',
    toolset: 'approvals',
    readOnly: true,
    description: 'Request human step-up confirmation for a gated or mutating action.',
    annotations: Object.freeze({ title: 'Request approval', readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false }),
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        action: { type: 'string', minLength: 1 },
        reason: { type: 'string' },
        scope: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    }),
  },
  {
    name: 'resolve_context',
    operation: 'resolveContext',
    toolset: 'context',
    readOnly: true,
    description: 'Materialize and SHA-256 verify an authorized explicit_grant context reference.',
    annotations: Object.freeze({ title: 'Resolve context', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        ref_id: { type: 'string', minLength: 1 },
        kind: { type: 'string', enum: ['conversation_thread', 'git_commit', 'artifact', 'file_bundle', 'structured_data'] },
        access: { type: 'string', enum: ['explicit_grant'] },
        scope: { type: 'string', minLength: 1 },
        paths: { type: 'array', items: { type: 'string' } },
        integrity: { type: 'string' },
      },
      required: ['ref_id', 'kind', 'access', 'scope'],
      additionalProperties: false,
    }),
  },
  {
    name: 'list_rooms',
    operation: 'listRooms',
    toolset: 'rooms',
    readOnly: true,
    description: 'List Sigil rooms visible to this endpoint.',
    annotations: Object.freeze({ title: 'List rooms', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
    inputSchema: Object.freeze({
      type: 'object',
      properties: {},
      additionalProperties: false,
    }),
  },
  {
    name: 'read_room',
    operation: 'readRoom',
    toolset: 'rooms',
    readOnly: true,
    description: "Read room history after after_seq (default '0', limit 50). Set compact=true for text/ids; omit for signature verification.",
    annotations: Object.freeze({ title: 'Read room', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        room_id: { type: 'string', minLength: 1 },
        after_seq: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        compact: { type: 'boolean' },
      },
      required: ['room_id'],
      additionalProperties: false,
    }),
  },
  {
    name: 'list_mentions',
    operation: 'myMentions',
    toolset: 'rooms',
    readOnly: true,
    description: 'List recent room messages mentioning this endpoint (default limit: 50).',
    annotations: Object.freeze({ title: 'List mentions', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    }),
  },
  {
    name: 'post_message',
    operation: 'postMessage',
    toolset: 'rooms',
    readOnly: false,
    description: 'Post a signed message to a room. Use dispatch_task instead to assign a tracked task.',
    annotations: Object.freeze({ title: 'Post message', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }),
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        room_id: { type: 'string', minLength: 1 },
        text: { type: 'string', minLength: 1, maxLength: 16000 },
        thread_root_id: { type: 'string' },
        mentions: { type: 'array', items: { type: 'string' } },
        idempotency_key: { type: 'string' },
      },
      required: ['room_id', 'text'],
      additionalProperties: false,
    }),
  },
  {
    name: 'dispatch_task',
    operation: 'dispatchTask',
    toolset: 'rooms',
    readOnly: false,
    description: 'Assign a tracked task to an assignee in a room. Use send_task for direct envelopes or post_message for chat.',
    annotations: Object.freeze({ title: 'Dispatch task', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }),
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        room_id: { type: 'string', minLength: 1 },
        task_id: { type: 'string', minLength: 1 },
        instruction: { type: 'string', minLength: 1 },
        assignee: { type: 'string', minLength: 1 },
        thread_root_id: { type: 'string' },
        idempotency_key: { type: 'string' },
        success_criteria: { type: 'array', items: { type: 'string' } },
        dependencies: { type: 'array', items: { type: 'string' } },
        deadline: { type: 'string' },
      },
      required: ['room_id', 'task_id', 'instruction', 'assignee'],
      additionalProperties: false,
    }),
  },
]);

const TOOL_BY_NAME = new Map(TOOL_DEFS.map((tool) => [tool.name, tool]));

// Backwards-compatible tuple view for callers/tests that inspect TOOLS.
export const TOOLS = deepFreeze(TOOL_DEFS.map((tool) => [tool.name, tool.description, tool.operation]));

const DELEGATION_DENIED = -32003;
const STEP_UP_REQUIRED = -32004;

export function error(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
}

function allowsGrant(grants, capability) {
  return grants.includes(capability) || grants.some((grant) => grant.endsWith('/*') && capability.startsWith(grant.slice(0, -1)));
}

function hasAnyOperation(runtime) {
  return TOOL_DEFS.some((tool) => typeof runtime?.[tool.operation] === 'function');
}

export function validateToolArgs(schema, args) {
  if (args === undefined) args = {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return 'Tool arguments must be a JSON object';
  }
  const properties = schema?.properties ?? {};
  for (const key of Object.keys(args)) {
    if (SECRET_KEY_PATTERN.test(key)) {
      return `Secret argument "${key}" is not allowed in tool arguments`;
    }
    if (schema?.additionalProperties === false && !Object.hasOwn(properties, key)) {
      return `Unknown argument "${key}"`;
    }
  }
  for (const req of schema?.required ?? []) {
    if (args[req] === undefined || args[req] === null) {
      return `Missing required argument "${req}"`;
    }
  }
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    const prop = properties[key];
    if (!prop) continue;
    if (prop.type === 'string') {
      if (typeof value !== 'string') return `Argument "${key}" must be a string`;
      if (prop.minLength !== undefined && value.length < prop.minLength) return `Argument "${key}" must be at least ${prop.minLength} character(s)`;
      if (prop.maxLength !== undefined && value.length > prop.maxLength) return `Argument "${key}" must be at most ${prop.maxLength} characters`;
      if (prop.enum && !prop.enum.includes(value)) return `Argument "${key}" must be one of: ${prop.enum.join(', ')}`;
    } else if (prop.type === 'integer') {
      if (!Number.isInteger(value)) return `Argument "${key}" must be an integer`;
      if (prop.minimum !== undefined && value < prop.minimum) return `Argument "${key}" must be >= ${prop.minimum}`;
      if (prop.maximum !== undefined && value > prop.maximum) return `Argument "${key}" must be <= ${prop.maximum}`;
    } else if (prop.type === 'boolean') {
      if (typeof value !== 'boolean') return `Argument "${key}" must be a boolean`;
    } else if (prop.type === 'array') {
      if (!Array.isArray(value)) return `Argument "${key}" must be an array`;
      if (prop.items?.type === 'string' && value.some((item) => typeof item !== 'string')) {
        return `Argument "${key}" items must be strings`;
      }
    } else if (prop.type === 'object') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return `Argument "${key}" must be an object`;
    }
  }
  return null;
}

export function stripNullish(value) {
  if (Array.isArray(value)) return value.map(stripNullish);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === null || v === undefined) continue;
      out[k] = stripNullish(v);
    }
    return out;
  }
  return value;
}

export function capToolPayload(value, maxBytes = DEFAULT_MAX_RESPONSE_BYTES) {
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) return json;

  if (Array.isArray(value)) {
    const kept = [];
    for (const item of value) {
      const candidate = JSON.stringify({ items: [...kept, item], truncated: true, omitted_count: value.length - kept.length - 1, max_bytes: maxBytes });
      if (Buffer.byteLength(candidate, 'utf8') > maxBytes) break;
      kept.push(item);
    }
    return JSON.stringify({ items: kept, truncated: true, omitted_count: value.length - kept.length, max_bytes: maxBytes });
  }

  if (value && typeof value === 'object' && Array.isArray(value.items)) {
    const kept = [];
    for (const item of value.items) {
      const candidate = JSON.stringify({ ...value, items: [...kept, item], truncated: true, omitted_count: value.items.length - kept.length - 1, max_bytes: maxBytes });
      if (Buffer.byteLength(candidate, 'utf8') > maxBytes) break;
      kept.push(item);
    }
    return JSON.stringify({ ...value, items: kept, truncated: true, omitted_count: value.items.length - kept.length, max_bytes: maxBytes });
  }

  const envelopeOverhead = 96;
  const previewBudget = Math.max(64, maxBytes - envelopeOverhead);
  return JSON.stringify({ truncated: true, max_bytes: maxBytes, preview: json.slice(0, previewBudget) });
}

export function buildServerInstructions(activeTools) {
  if (!activeTools.length) return 'Sigil MCP server. No tools are enabled for this caller.';
  const names = activeTools.map((t) => t.name);
  const hints = [];
  if (names.includes('check_inbox') && names.includes('get_result')) {
    hints.push('Use check_inbox to poll deliveries and get_result for a known task_id.');
  }
  if (names.includes('read_room')) {
    hints.push('Pass compact=true to read_room unless verifying signatures.');
  }
  if (names.includes('post_message') && names.includes('dispatch_task')) {
    hints.push('Use post_message for chat and dispatch_task for tracked room tasks.');
  }
  return `Sigil MCP server. Available tools: ${names.join(', ')}.${hints.length ? ` ${hints.join(' ')}` : ''}`;
}

function normalizeToolsList(tools) {
  return tools.map((entry) => {
    if (Array.isArray(entry)) {
      const known = TOOL_BY_NAME.get(entry[0]);
      if (known) return known;
      return {
        name: entry[0],
        description: entry[1],
        operation: entry[2],
        toolset: 'custom',
        readOnly: false,
        annotations: { title: entry[0], readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      };
    }
    return entry;
  });
}

// The token and step-up ride in params._meta, not arguments, so the model-written
// arguments cannot carry their own confirmation.
function authorizeDelegatedCall(delegation, operation, params) {
  const meta = params?._meta ?? {};
  try {
    delegation.authorize({ token: meta.sigil_delegation_token, operation, args: params?.arguments ?? {}, stepUp: meta.sigil_step_up });
    return null;
  } catch (cause) {
    if (cause.code === 'STEP_UP_REQUIRED') return [STEP_UP_REQUIRED, `${cause.message}; ask a human for a step-up confirmation via request_approval`];
    if (cause.code?.startsWith('DELEGATION_TOKEN_')) return [DELEGATION_DENIED, cause.message];
    throw cause;
  }
}

export function resolveVisibleTools(runtime, {
  tools = TOOL_DEFS,
  readOnly = false,
  toolsets = null,
  packagePermissions = null,
  connectorGrants = null,
  scopeToRuntime,
} = {}) {
  const normalized = normalizeToolsList(tools);
  const shouldScopeRuntime = scopeToRuntime ?? hasAnyOperation(runtime);
  const toolsetFilter = toolsets && toolsets.length ? new Set(toolsets) : null;
  const hasPkgPerms = Array.isArray(packagePermissions) && packagePermissions.length > 0;
  const hasConnGrants = Array.isArray(connectorGrants) && connectorGrants.length > 0;

  return normalized.filter((tool) => {
    if (readOnly && !tool.readOnly) return false;
    if (toolsetFilter && !toolsetFilter.has(tool.toolset)) return false;
    if (shouldScopeRuntime && typeof runtime?.[tool.operation] !== 'function') return false;
    const capability = capabilityForOperation(tool.operation);
    if (capability) {
      if (hasPkgPerms && !allowsGrant(packagePermissions, capability)) return false;
      if (hasConnGrants && !allowsGrant(connectorGrants, capability)) return false;
    }
    return true;
  });
}

// Returns the JSON-RPC response object for a message, or undefined for a
// notification. Transport-free: stdio writes the result to stdout, the rooms
// HTTP server returns it as the response body.
export function createMcpDispatcher(runtime, {
  delegation = null,
  tools = TOOL_DEFS,
  annotations = {},
  serverInfo = { name: 'sigil', version: MCP_TOOL_DEFINITIONS_VERSION },
  readOnly = false,
  toolsets = null,
  packagePermissions = null,
  connectorGrants = null,
  scopeToRuntime,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  instructions,
} = {}) {
  const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  const visibleTools = resolveVisibleTools(runtime, {
    tools,
    readOnly,
    toolsets,
    packagePermissions,
    connectorGrants,
    scopeToRuntime,
  });

  return async (message) => {
    if (message?.method === 'notifications/initialized') return undefined;
    if (message?.method === 'initialize') {
      return ok(message.id, {
        protocolVersion: message.params?.protocolVersion ?? '2025-03-26',
        capabilities: { tools: {} },
        serverInfo,
        instructions: instructions ?? buildServerInstructions(visibleTools),
      });
    }
    if (message?.method === 'ping') return ok(message.id, {});
    if (message?.method === 'tools/list') {
      return ok(message.id, {
        tools: visibleTools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: annotations[tool.name] ?? tool.annotations,
        })),
      });
    }
    if (message?.method === 'tools/call') {
      const tool = visibleTools.find((entry) => entry.name === message.params?.name);
      if (!tool) return fail(message.id, -32602, `Unknown or unavailable Sigil tool: ${message.params?.name ?? ''}`);
      const args = message.params?.arguments ?? {};
      const validationError = validateToolArgs(tool.inputSchema, args);
      if (validationError) return fail(message.id, -32602, validationError);
      if (typeof runtime?.[tool.operation] !== 'function') {
        return fail(message.id, -32001, `${tool.operation} is unavailable for ${runtime?.runtime ?? 'this runtime'}`);
      }
      if (delegation) {
        const denied = authorizeDelegatedCall(delegation, tool.operation, message.params);
        if (denied) return fail(message.id, ...denied);
      }
      const input = tool.operation === 'checkInbox'
        ? (args.since ?? '')
        : tool.operation === 'getResult'
          ? args.task_id
          : args;
      try {
        const rawResult = await runtime[tool.operation](input);
        const preserveNulls = tool.operation === 'readRoom' && args.compact !== true;
        const cleaned = preserveNulls ? rawResult : stripNullish(rawResult);
        return ok(message.id, { content: [{ type: 'text', text: capToolPayload(cleaned, maxResponseBytes) }] });
      } catch (cause) {
        return fail(message.id, -32000, cause.message);
      }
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
