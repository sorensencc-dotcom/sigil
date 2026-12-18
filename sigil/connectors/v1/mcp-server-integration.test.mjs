import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createMcpDispatcher } from './mcp-handler.mjs';
import { createRoomsMcpHttpServer, ROOMS_MCP_PATH } from './rooms-mcp-http.mjs';
import { createMcpMemoryBridge } from './mcp-memory-bridge.mjs';

const VALID_ARGS_BY_TOOL = {
  send_task: { envelope: { protocol: 'sigil/1', message_id: 'msg_1' } },
  check_inbox: { since: 'seq_0' },
  get_result: { task_id: 'task_1' },
  ack_delivery: { delivery_id: 'del_1', outcome: 'processed' },
  request_approval: { action: 'deploy', reason: 'release', scope: 'prod' },
  resolve_context: { ref_id: 'ref_1', kind: 'file_bundle', access: 'explicit_grant', scope: 'sigil.core/test', paths: ['a.txt'], integrity: 'sha256:00' },
  list_rooms: {},
  read_room: { room_id: 'room_1', after_seq: '0', limit: 10, compact: true },
  list_mentions: { limit: 10 },
  post_message: { room_id: 'room_1', text: 'hello' },
  dispatch_task: { room_id: 'room_1', task_id: 'task_1', instruction: 'check', assignee: 'ep_codex' },
};

function makeSpyRuntime() {
  const calls = [];
  const op = (name, responseFactory) => async (input) => {
    calls.push({ op: name, input });
    return responseFactory ? responseFactory(input) : { ok: true, op: name, nullable: null };
  };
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
      listRooms: op('listRooms', () => [{ conversation_id: 'room_1', null_field: null }]),
      readRoom: op('readRoom', () => ({ items: [{ room_seq: '1', text: 'hi', null_field: null }], next_after_seq: '1' })),
      myMentions: op('myMentions', () => [{ message_id: 'm1', null_field: null }]),
      postMessage: op('postMessage'),
      dispatchTask: op('dispatchTask'),
    },
  };
}

function assertToolMetadataInvariants(tools) {
  assert.ok(tools.length > 0 && tools.length < 25, `tool count ${tools.length} must be in (0, 25)`);
  const listJson = JSON.stringify({ tools });
  const roughTokens = Math.ceil(listJson.length / 4);
  assert.ok(roughTokens < 6000, `tools/list rough tokens ${roughTokens} must be < 6000`);

  for (const tool of tools) {
    assert.match(tool.name, /^[a-z]+_[a-z_]+$/, `${tool.name} must use verb_noun snake_case`);
    assert.ok(!tool.name.startsWith('sigil_'), `${tool.name} must not have area prefix`);
    assert.ok(tool.description.length > 0 && tool.description.length <= 250, `${tool.name} description length ${tool.description.length} must be <= 250`);
    assert.ok(tool.annotations && typeof tool.annotations === 'object', `${tool.name} must include annotations`);
    assert.equal(typeof tool.annotations.readOnlyHint, 'boolean', `${tool.name} missing readOnlyHint`);
    assert.equal(typeof tool.annotations.destructiveHint, 'boolean', `${tool.name} missing destructiveHint`);
    assert.equal(typeof tool.annotations.openWorldHint, 'boolean', `${tool.name} missing openWorldHint`);
    assert.equal(tool.inputSchema?.type, 'object', `${tool.name} inputSchema must be object`);
    assert.equal(tool.inputSchema?.additionalProperties, false, `${tool.name} inputSchema must set additionalProperties: false`);
    assert.equal(tool.inputSchema?.anyOf, undefined, `${tool.name} inputSchema must not have root anyOf`);
    assert.equal(tool.inputSchema?.oneOf, undefined, `${tool.name} inputSchema must not have root oneOf`);
  }
}

test('dynamic tools/list integration: every advertised tool is covered, validated, and strips/caps responses', async () => {
  const { runtime, calls } = makeSpyRuntime();
  const dispatch = createMcpDispatcher(runtime, { maxResponseBytes: 512 });

  const init = await dispatch({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  assert.ok(init.result.instructions.includes('check_inbox'));

  const list = await dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const tools = list.result.tools;
  assertToolMetadataInvariants(tools);

  for (const tool of tools) {
    assert.ok(Object.hasOwn(VALID_ARGS_BY_TOOL, tool.name), `Uncovered advertised tool in tools/list: ${tool.name}`);

    // Unknown argument must fail before hitting backend.
    const beforeUnknown = calls.length;
    const unknownRes = await dispatch({
      jsonrpc: '2.0',
      id: `unknown-${tool.name}`,
      method: 'tools/call',
      params: { name: tool.name, arguments: { ...VALID_ARGS_BY_TOOL[tool.name], unexpected_extra_key: 1 } },
    });
    assert.equal(unknownRes.error.code, -32602, `${tool.name} should reject unknown keys`);
    assert.equal(calls.length, beforeUnknown, `${tool.name} touched backend on unknown key`);

    // Secret-looking argument must fail before hitting backend.
    const secretRes = await dispatch({
      jsonrpc: '2.0',
      id: `secret-${tool.name}`,
      method: 'tools/call',
      params: { name: tool.name, arguments: { ...VALID_ARGS_BY_TOOL[tool.name], api_key: 'sk-test' } },
    });
    assert.equal(secretRes.error.code, -32602, `${tool.name} should reject secret keys`);
    assert.equal(calls.length, beforeUnknown, `${tool.name} touched backend on secret key`);

    // Valid call must succeed and strip nulls.
    const validRes = await dispatch({
      jsonrpc: '2.0',
      id: `ok-${tool.name}`,
      method: 'tools/call',
      params: { name: tool.name, arguments: VALID_ARGS_BY_TOOL[tool.name] },
    });
    assert.equal(validRes.error, undefined, `${tool.name} valid call failed: ${validRes.error?.message}`);
    const parsed = JSON.parse(validRes.result.content[0].text);
    assert.equal(JSON.stringify(parsed).includes('"nullable":null'), false, `${tool.name} leaked null boilerplate`);
    assert.equal(JSON.stringify(parsed).includes('"null_field":null'), false, `${tool.name} leaked null_field`);
  }

  // Response payload cap test.
  const bigRuntime = {
    runtime: 'codex',
    listRooms: async () => Array.from({ length: 50 }, (_, i) => ({ conversation_id: `room_${i}`, topic: 'x'.repeat(30) })),
  };
  const cappedDispatch = createMcpDispatcher(bigRuntime, { maxResponseBytes: 300 });
  const cappedRes = await cappedDispatch({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'list_rooms', arguments: {} } });
  const cappedText = cappedRes.result.content[0].text;
  assert.ok(Buffer.byteLength(cappedText, 'utf8') <= 300, 'response must respect maxResponseBytes');
  assert.equal(JSON.parse(cappedText).truncated, true);
});

test('per-caller scoping: readOnly, toolsets, runtime availability, and capability grants', async () => {
  const { runtime } = makeSpyRuntime();

  // 1. readOnly mode hides mutating tools and omits them from instructions.
  const roDispatch = createMcpDispatcher(runtime, { readOnly: true });
  const roInit = await roDispatch({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  const roList = await roDispatch({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  for (const tool of roList.result.tools) {
    assert.equal(tool.annotations.readOnlyHint, true, `${tool.name} should be read-only`);
  }
  assert.equal(roList.result.tools.some((t) => t.name === 'post_message'), false);
  assert.equal(roInit.result.instructions.includes('post_message'), false);
  const blockedWrite = await roDispatch({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'post_message', arguments: VALID_ARGS_BY_TOOL.post_message } });
  assert.equal(blockedWrite.error.code, -32602);

  // 2. toolsets=['rooms'] hides non-room tools and updates instructions.
  const roomsDispatch = createMcpDispatcher(runtime, { toolsets: ['rooms'] });
  const roomsInit = await roomsDispatch({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  const roomsList = await roomsDispatch({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(roomsList.result.tools.map((t) => t.name).sort(), ['dispatch_task', 'list_mentions', 'list_rooms', 'post_message', 'read_room']);
  assert.equal(roomsInit.result.instructions.includes('check_inbox'), false);

  // 3. capability grant filtering hides ungranted tools.
  const capDispatch = createMcpDispatcher(runtime, {
    packagePermissions: ['sigil.task/read_inbox', 'sigil.task/read_result'],
    connectorGrants: ['sigil.task/read_inbox'],
    toolsets: ['tasks'],
  });
  const capList = await capDispatch({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(capList.result.tools.map((t) => t.name), ['check_inbox']);
});

test('rooms HTTP server supports ?read_only=true and ?toolsets= narrowing dynamically', async (t) => {
  const { runtime } = makeSpyRuntime();
  const app = createRoomsMcpHttpServer({
    runtime,
    relayUrl: 'http://127.0.0.1:1',
    relayToken: 'relay-tok',
    publicUrl: 'https://rooms.example.com',
    authorizeUrl: 'https://rooms.example.com/authorize',
    fetchImpl: async () => new Response(JSON.stringify({
      active: true,
      scope: 'rooms',
      aud: 'https://rooms.example.com/mcp/rooms',
      exp: Math.floor(Date.now() / 1000) + 300,
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => app.server.close(resolve)));
  const base = `http://127.0.0.1:${app.server.address().port}${ROOMS_MCP_PATH}`;

  const callHttp = async (query, body) => {
    const res = await fetch(`${base}${query}`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.json();
  };

  const roList = await callHttp('?read_only=true', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assertToolMetadataInvariants(roList.result.tools);
  assert.deepEqual(roList.result.tools.map((t) => t.name).sort(), ['list_mentions', 'list_rooms', 'read_room']);

  const roInit = await callHttp('?read_only=true', { jsonrpc: '2.0', id: 2, method: 'initialize' });
  assert.equal(roInit.result.instructions.includes('post_message'), false);

  const emptyToolset = await callHttp('?toolsets=tasks', { jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.deepEqual(emptyToolset.result.tools, []);
});

test('memory bridge tools/list has strict schemas, annotations, and rejects unknown keys', async (t) => {
  const bridge = createMcpMemoryBridge();
  const server = http.createServer(async (req, res) => {
    if (!(await bridge.handleRequest(req, res))) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    bridge.close();
    return new Promise((resolve) => server.close(resolve));
  });
  const url = `http://127.0.0.1:${server.address().port}/mcp/memory`;

  const listRes = await (await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })).json();
  const commitTool = listRes.result.tools.find((tool) => tool.name === 'commit_handoff_memory');
  assert.ok(commitTool, 'commit_handoff_memory must be advertised');
  assertToolMetadataInvariants([commitTool]);

  const badCall = await (await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'commit_handoff_memory', arguments: { handoff: {}, unexpected: true } },
    }),
  })).json();
  assert.equal(badCall.error.code, -32602);
});
