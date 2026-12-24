import test from 'node:test';
import assert from 'node:assert/strict';
import { MCP_TOOL_DEFINITIONS_VERSION } from './mcp-handler.mjs';
import { createRoomsMcpHttpServer, ROOMS_MCP_PATH } from './rooms-mcp-http.mjs';

const PUBLIC = 'https://rooms-mcp.example.test';
const AUTHORIZE = 'https://rooms.example.test/v1/connector-oauth/authorize';
const RESOURCE = `${PUBLIC}${ROOMS_MCP_PATH}`;

// A fake relay: answers the three connector-oauth routes and records calls.
function fakeRelay({ introspect } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push({ path, headers: init.headers, body: init.body });
    if (path === '/v1/connector-oauth/introspect') {
      const token = new URLSearchParams(init.body).get('token');
      const body = introspect ? introspect(token) : (token === 'good' ? { active: true, scope: 'rooms', client_id: 'coc_1', sub: 'hum_1', exp: 4102444800, aud: RESOURCE } : { active: false });
      if (body instanceof Error) throw body;
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (path === '/v1/connector-oauth/register') return new Response(JSON.stringify({ client_id: 'coc_1' }), { status: 201 });
    if (path === '/v1/connector-oauth/token') return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    return new Response('{}', { status: 404 });
  };
  return { calls, fetchImpl };
}

function fakeRuntime() {
  const posted = [];
  return {
    posted,
    runtime: {
      runtime: 'test',
      listRooms: async () => [{ conversation_id: 'room_1' }],
      readRoom: async ({ room_id }) => ({ items: [], room_id }),
      postMessage: async (args) => { posted.push(args); return { code: 'OK' }; },
      myMentions: async () => [],
      dispatchTask: async () => { throw new Error('must not be reachable'); },
    },
  };
}

async function start(options = {}) {
  const relay = options.relay ?? fakeRelay();
  const { runtime, posted } = fakeRuntime();
  const app = createRoomsMcpHttpServer({
    runtime,
    relayUrl: 'http://127.0.0.1:1',
    relayToken: 'relay-secret',
    publicUrl: PUBLIC,
    authorizeUrl: AUTHORIZE,
    fetchImpl: relay.fetchImpl,
    ...options.server,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { base, relay, posted, close: () => new Promise((resolve) => app.server.close(resolve)) };
}

const rpc = (base, body, headers = {}) => fetch(`${base}${ROOMS_MCP_PATH}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer good', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

test('publishes protected resource metadata at both well-known paths', async (t) => {
  const s = await start(); t.after(s.close);
  for (const path of ['/.well-known/oauth-protected-resource', `/.well-known/oauth-protected-resource${ROOMS_MCP_PATH}`]) {
    const body = await (await fetch(`${s.base}${path}`)).json();
    assert.equal(body.resource, RESOURCE);
    assert.deepEqual(body.authorization_servers, [PUBLIC]);
    assert.deepEqual(body.scopes_supported, ['rooms']);
  }
});

test('authorization server metadata sends the browser to the relay and keeps register and token here', async (t) => {
  const s = await start(); t.after(s.close);
  const body = await (await fetch(`${s.base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(body.issuer, PUBLIC);
  assert.equal(body.authorization_endpoint, AUTHORIZE);
  assert.equal(body.token_endpoint, `${PUBLIC}/oauth/token`);
  assert.equal(body.registration_endpoint, `${PUBLIC}/oauth/register`);
  assert.deepEqual(body.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(body.token_endpoint_auth_methods_supported, ['none']);
});

test('an MCP call with no token gets 401 pointing at the resource metadata', async (t) => {
  const s = await start(); t.after(s.close);
  const response = await rpc(s.base, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { authorization: '' });
  assert.equal(response.status, 401);
  const header = response.headers.get('www-authenticate');
  assert.match(header, /^Bearer /);
  assert.match(header, new RegExp(`resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource${ROOMS_MCP_PATH}"`));
  assert.equal(s.relay.calls.length, 0);
});

test('an inactive token gets 401 invalid_token', async (t) => {
  const s = await start(); t.after(s.close);
  const response = await rpc(s.base, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { authorization: 'Bearer stale' });
  assert.equal(response.status, 401);
  assert.match(response.headers.get('www-authenticate'), /error="invalid_token"/);
});

test('a token for another resource or without the rooms scope is refused', async (t) => {
  const relay = fakeRelay({
    introspect: (token) => token === 'other-aud'
      ? { active: true, scope: 'rooms', exp: 4102444800, aud: 'https://elsewhere.test/mcp' }
      : { active: true, scope: 'mail', exp: 4102444800 },
  });
  const s = await start({ relay }); t.after(s.close);
  assert.equal((await rpc(s.base, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { authorization: 'Bearer other-aud' })).status, 401);
  assert.equal((await rpc(s.base, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { authorization: 'Bearer no-scope' })).status, 401);
});

test('when the relay cannot be reached the call gets 503, not 401, so the client keeps its token', async (t) => {
  const relay = fakeRelay({ introspect: () => new Error('connect ECONNREFUSED') });
  const s = await start({ relay }); t.after(s.close);
  assert.equal((await rpc(s.base, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 503);
});

test('introspection uses the connector relay bearer and is cached briefly', async (t) => {
  const s = await start(); t.after(s.close);
  await rpc(s.base, { jsonrpc: '2.0', id: 1, method: 'ping' });
  await rpc(s.base, { jsonrpc: '2.0', id: 2, method: 'ping' });
  const introspections = s.relay.calls.filter((c) => c.path === '/v1/connector-oauth/introspect');
  assert.equal(introspections.length, 1);
  assert.equal(introspections[0].headers.authorization, 'Bearer relay-secret');
});

test('tools/list offers only the four room tools, with read-only hints', async (t) => {
  const s = await start(); t.after(s.close);
  const body = await (await rpc(s.base, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json();
  const names = body.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ['list_mentions', 'list_rooms', 'post_message', 'read_room']);
  const byName = Object.fromEntries(body.result.tools.map((tool) => [tool.name, tool]));
  assert.equal(byName.read_room.annotations.readOnlyHint, true);
  assert.equal(byName.post_message.annotations.readOnlyHint, false);
  assert.equal(byName.post_message.inputSchema.required.includes('text'), true);
});

test('initialize, then tools/call reaches the runtime', async (t) => {
  const s = await start(); t.after(s.close);
  const init = await (await rpc(s.base, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
  assert.deepEqual(init.result.serverInfo, { name: 'sigil-rooms', version: MCP_TOOL_DEFINITIONS_VERSION });
  assert.deepEqual(init.result.capabilities, { tools: {} });
  const call = await (await rpc(s.base, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'post_message', arguments: { room_id: 'room_1', text: 'hi' } } })).json();
  assert.deepEqual(JSON.parse(call.result.content[0].text), { code: 'OK' });
  assert.deepEqual(s.posted, [{ room_id: 'room_1', text: 'hi' }]);
});

test('task dispatch is not callable through this connector', async (t) => {
  const s = await start(); t.after(s.close);
  const body = await (await rpc(s.base, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dispatch_task', arguments: {} } })).json();
  assert.equal(body.error.code, -32602);
});

test('notifications get 202 with no body; batches get an array', async (t) => {
  const s = await start(); t.after(s.close);
  const note = await rpc(s.base, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(note.status, 202);
  assert.equal(await note.text(), '');
  const batch = await (await rpc(s.base, [{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }])).json();
  assert.deepEqual(batch, [{ jsonrpc: '2.0', id: 1, result: {} }]);
});

test('GET and DELETE on the MCP path get 405; bad JSON gets a parse error', async (t) => {
  const s = await start(); t.after(s.close);
  assert.equal((await fetch(`${s.base}${ROOMS_MCP_PATH}`)).status, 405);
  assert.equal((await fetch(`${s.base}${ROOMS_MCP_PATH}`, { method: 'DELETE' })).status, 405);
  const bad = await rpc(s.base, '{not json');
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, -32700);
});

test('a browser Origin that is not allowed is refused before the token is checked', async (t) => {
  const s = await start(); t.after(s.close);
  const response = await rpc(s.base, { jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://evil.test' });
  assert.equal(response.status, 403);
  assert.equal(s.relay.calls.length, 0);
  assert.equal((await rpc(s.base, { jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://claude.ai' })).status, 200);
});

test('register and token pass through to the relay with the relay bearer and keep its status', async (t) => {
  const s = await start(); t.after(s.close);
  const registered = await fetch(`${s.base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }) });
  assert.equal(registered.status, 201);
  assert.deepEqual(await registered.json(), { client_id: 'coc_1' });
  const token = await fetch(`${s.base}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=authorization_code&code=x' });
  assert.equal(token.status, 400);
  assert.equal(token.headers.get('cache-control'), 'no-store');
  const [reg, tok] = s.relay.calls;
  assert.equal(reg.path, '/v1/connector-oauth/register');
  assert.equal(reg.headers['content-type'], 'application/json');
  assert.equal(reg.headers.authorization, 'Bearer relay-secret');
  assert.equal(tok.path, '/v1/connector-oauth/token');
  assert.equal(tok.body, 'grant_type=authorization_code&code=x');
});

test('refuses a non-https public or authorize URL', () => {
  const { runtime } = fakeRuntime();
  const base = { runtime, relayUrl: 'http://127.0.0.1:1', relayToken: 't', publicUrl: PUBLIC, authorizeUrl: AUTHORIZE };
  assert.throws(() => createRoomsMcpHttpServer({ ...base, publicUrl: 'http://rooms-mcp.example.test' }), /https/);
  assert.throws(() => createRoomsMcpHttpServer({ ...base, authorizeUrl: 'http://rooms.example.test/authorize' }), /https/);
});
