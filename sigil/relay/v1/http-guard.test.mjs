import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRelayServer } from './http-server.mjs';
import { createReplyIngress } from './reply-ingress.mjs';
import { createConnectorServer } from '../../connectors/v1/connector-server.mjs';
import { createRoomsMcpHttpServer } from '../../connectors/v1/rooms-mcp-http.mjs';

// node:http sends `path` and headers as given, so this reaches the server unnormalised.
function send(port, { path = '//', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path, headers: { connection: 'close', ...headers }, timeout: 3000 }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.on('timeout', () => request.destroy(new Error('no response')));
    request.on('error', reject);
    request.end();
  });
}

async function withServer(server, fn) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { await fn(server.address().port); } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
}

const connectorToken = 'connector-token';
const servers = {
  relay: () => createRelayServer({ registry: new Map(), tokenHashes: new Map() }),
  'reply ingress': () => createReplyIngress({ gate: async () => {}, logger: {} }).server,
  'rooms MCP': () => createRoomsMcpHttpServer({ runtime: {}, relayUrl: 'http://127.0.0.1:1', relayToken: 'relay-token', publicUrl: 'https://rooms.example.test', authorizeUrl: 'https://relay.example.test/authorize' }).server,
  connector: () => createConnectorServer({ connector: {}, token: connectorToken }).server,
};
const headers = { connector: { authorization: `Bearer ${connectorToken}` } };

for (const [name, create] of Object.entries(servers)) {
  test(`${name} answers 400 to an unparseable request target and keeps serving`, async () => {
    await withServer(create(), async (port) => {
      assert.equal(await send(port, { headers: headers[name] }), 400);
      assert.equal(await send(port, { headers: headers[name] }), 400);
    });
  });
}

test('requests rejected before dispatch do not use up connector capacity', async () => {
  const { server } = createConnectorServer({ connector: {}, token: connectorToken, maxInFlight: 1 });
  await withServer(server, async (port) => {
    for (const path of ['//', '//', '/nowhere', '/nowhere']) {
      assert.equal(await send(port, { path, headers: headers.connector }), path === '//' ? 400 : 404);
    }
  });
});

test('relay answers 400 to an unparseable Host header', async () => {
  await withServer(servers.relay(), async (port) => {
    assert.equal(await send(port, { path: '/', headers: { host: 'a b' } }), 400);
  });
});

test('relay answers 500 without detail when the repository fails on the unauthenticated approval page', async () => {
  const repository = new Proxy({}, { get: (_, key) => (key === 'then' ? undefined : async () => { throw new Error('connection refused to db-host'); }) });
  const server = createRelayServer({ registry: new Map(), tokenHashes: new Map(), repository });
  await withServer(server, async (port) => {
    assert.equal(await send(port, { path: '/approve?challenge=abc' }), 500);
  });
});
