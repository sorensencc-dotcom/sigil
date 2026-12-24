import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
// Import only the dispatch core and the rooms server here. mcp-memory-bridge.mjs
// loads the transcript verifier and its canonical JSON dependency, so the pin for
// commit_handoff_memory lives in mcp-memory-bridge.test.mjs.
import * as handler from './mcp-handler.mjs';
import * as rooms from './rooms-mcp-http.mjs';

const golden = JSON.parse(fs.readFileSync(new URL('./mcp-tool-definitions.golden.json', import.meta.url), 'utf8'));
const DRIFT = 'MCP tool definitions changed. Bump MCP_TOOL_DEFINITIONS_VERSION in mcp-handler.mjs and update mcp-tool-definitions.golden.json in the same commit.';
// Keep each published version bound to its reviewed snapshot.
const SNAPSHOT_DIGESTS = {
  '2.0.0': '2bde52d87609bacc353c21455f4a822322fe8b1b898e19b1c0da692ff78b17f5',
};
const MUTATING_TOOLS = ['send_task', 'ack_delivery', 'post_message', 'dispatch_task'];

const SURFACES = [
  { name: 'sigil', options: {} },
  { name: 'sigil-rooms', options: { tools: rooms.ROOMS_TOOLS, annotations: rooms.ROOMS_ANNOTATIONS } },
];

async function advertisedTools(runtime, options) {
  const dispatch = handler.createMcpDispatcher(runtime, options);
  const response = await dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  return JSON.parse(JSON.stringify(response.result.tools));
}

// Recurses into frozen objects too: a frozen object can still hold mutable ones.
function mutablePaths(value, path) {
  if (value === null || typeof value !== 'object') return [];
  const nested = Object.entries(value).flatMap(([key, child]) => mutablePaths(child, `${path}.${key}`));
  return Object.isFrozen(value) ? nested : [path, ...nested];
}

test('the default server version is the pinned tool definition version', async () => {
  const response = await handler.createMcpDispatcher({})({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  assert.equal(handler.MCP_TOOL_DEFINITIONS_VERSION, golden.version, DRIFT);
  const digest = createHash('sha256').update(JSON.stringify(golden)).digest('hex');
  assert.equal(digest, SNAPSHOT_DIGESTS[golden.version], DRIFT);
  assert.deepEqual(response.result.serverInfo, { name: 'sigil', version: golden.version }, DRIFT);
});

for (const { name, options } of SURFACES) {
  test(`${name}: advertised tools match the golden definitions`, async () => {
    assert.deepEqual(await advertisedTools({}, options), golden.servers[name], DRIFT);
  });

  test(`${name}: read-only mode hides and refuses the mutating tools`, async () => {
    const calls = [];
    const runtime = Object.fromEntries(handler.TOOL_DEFS.map((tool) => [tool.operation, async () => { calls.push(tool.name); return {}; }]));
    const expected = golden.servers[name].map((tool) => tool.name).filter((tool) => !MUTATING_TOOLS.includes(tool));
    assert.deepEqual((await advertisedTools(runtime, { ...options, readOnly: true })).map((tool) => tool.name), expected);

    const dispatch = handler.createMcpDispatcher(runtime, { ...options, readOnly: true });
    for (const tool of MUTATING_TOOLS) {
      const response = await dispatch({ jsonrpc: '2.0', id: tool, method: 'tools/call', params: { name: tool, arguments: {} } });
      assert.equal(response.error?.code, -32602, `${tool} must be refused in read-only mode`);
      assert.match(response.error.message, /Unknown or unavailable Sigil tool/);
    }
    assert.deepEqual(calls, []);
  });
}

test('tool definitions are frozen at every depth', () => {
  assert.deepEqual([
    ...mutablePaths(handler.TOOL_DEFS, 'TOOL_DEFS'),
    ...mutablePaths(handler.TOOLS, 'TOOLS'),
    ...mutablePaths(rooms.ROOMS_TOOLS, 'ROOMS_TOOLS'),
    ...mutablePaths(rooms.ROOMS_ANNOTATIONS, 'ROOMS_ANNOTATIONS'),
  ], []);
});

test('mutating a tool entry, a nested schema property or an annotation throws', () => {
  const readRoom = handler.TOOL_DEFS.find((tool) => tool.name === 'read_room');
  const attempts = {
    'add a tool': () => handler.TOOL_DEFS.push({ name: 'injected' }),
    'rewrite a description': () => { readRoom.description = readRoom.description; },
    'flip readOnly': () => { readRoom.readOnly = readRoom.readOnly; },
    'rewrite a nested property': () => { readRoom.inputSchema.properties.limit.maximum = readRoom.inputSchema.properties.limit.maximum; },
    'add a schema property': () => { readRoom.inputSchema.properties.injected = { type: 'string' }; },
    'extend required': () => readRoom.inputSchema.required.push('injected'),
    'rewrite an annotation': () => { readRoom.annotations.readOnlyHint = readRoom.annotations.readOnlyHint; },
    'add a rooms tool': () => rooms.ROOMS_TOOLS.push({ name: 'injected' }),
    'rewrite a rooms annotation': () => { rooms.ROOMS_ANNOTATIONS.post_message.readOnlyHint = rooms.ROOMS_ANNOTATIONS.post_message.readOnlyHint; },
  };
  for (const [label, attempt] of Object.entries(attempts)) assert.throws(attempt, TypeError, `should refuse to ${label}`);
});
