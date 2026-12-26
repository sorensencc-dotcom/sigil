// How long a request may take to arrive at the public listener, and how much
// it may send. Raw sockets, because an HTTP client would not send slowly.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { createPublicListener, PUBLIC_TIMEOUTS } from './public-listener.mjs';
import { readBody } from './wiring.mjs';

const O = 'https://rooms.example.com';
// The other limits are far away, so what closes a socket is the 300 ms one.
const SHORT = { headersMs: 60_000, requestMs: 300, uploadMs: 60_000, keepAliveMs: 5_000, checkMs: 25 };

async function listen(t, overrides = {}) {
  const echoLength = async ({ request, response }) => {
    const body = await readBody(request, 16 * 1024);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ received: body.length }));
    return true;
  };
  const server = createPublicListener({
    publicOrigin: O,
    authenticateCookie: async (request) => (request.headers.cookie ? { endpoint_id: 'e1' } : null),
    handleOAuthPublicRoute: echoLength, handleOAuthSessionRoute: echoLength, handleRoomRoute: echoLength, handleContactsRoute: echoLength,
    timeouts: SHORT,
    ...overrides,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  return server;
}

// `closed` resolves with what the server sent, once it has closed the socket.
function open(server, text = '') {
  const socket = net.connect(server.address().port, '127.0.0.1');
  let received = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => { received += chunk; });
  socket.on('error', () => {}); // a reset is one way to be closed
  if (text) socket.write(text);
  const closed = new Promise((resolve) => { socket.once('close', () => resolve(received)); });
  const reads = async (pattern) => { while (!pattern.test(received)) { assert.ok(!socket.destroyed, `closed after: ${received}`); await delay(5); } return received; };
  return { socket, closed, reads };
}
const within = (promise, ms = 5_000) => Promise.race([promise, delay(ms, undefined, { ref: false }).then(() => { throw new Error(`still open after ${ms} ms`); })]);
const head = (method, path, headers = {}) => `${method} ${path} HTTP/1.1\r\nhost: x\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`;
const statusOf = (received) => Number(/^HTTP\/1\.1 (\d+)/.exec(received)?.[1]);
// One byte every 20 ms, for as long as the socket lives.
function trickle(socket) {
  const timer = setInterval(() => { if (socket.writable) socket.write('x'); }, 20);
  socket.once('close', () => clearInterval(timer));
}

const START = '/v1/auth/oauth/github/start';
const UPLOAD = '/v1/rooms/room_1/attachments';
const SIGNED_IN = { cookie: 'c=1', origin: O, 'x-sigil-csrf': '1' };

test('production limits: 10 s for headers, 30 s for a request, 5 s idle', async (t) => {
  assert.deepEqual(PUBLIC_TIMEOUTS, { headersMs: 10_000, requestMs: 30_000, uploadMs: 300_000, keepAliveMs: 5_000, checkMs: 1_000 });
  const server = await listen(t, { timeouts: undefined });
  assert.equal(server.headersTimeout, 10_000);
  assert.equal(server.keepAliveTimeout, 5_000);
  // Node's one server-wide limit is the upload limit; see limitArrival.
  assert.equal(server.requestTimeout, 300_000);
});

test('a connection that never finishes its headers is closed', async (t) => {
  const server = await listen(t, { timeouts: { ...SHORT, headersMs: 150 } });
  const silent = open(server);
  const partial = open(server, 'GET /v1/auth/providers HTTP/1.1\r\nhost: x\r\n');
  const slow = open(server, 'GET /v1/auth/providers HTTP/1.1\r\nx-slow: ');
  trickle(slow.socket);
  await within(Promise.all([silent.closed, partial.closed, slow.closed]));
});

test('a body that arrives too slowly is answered 408 and closed', async (t) => {
  const server = await listen(t);
  const { socket, closed } = open(server, head('POST', START, { 'content-length': 1_000 }));
  trickle(socket);
  const received = await within(closed);
  assert.equal(statusOf(received), 408);
  assert.match(received, /REQUEST_TIMEOUT/);
  assert.match(received, /connection: close/i);
});

test('an early answer does not let the rest of the body arrive for longer', async (t) => {
  const server = await listen(t);
  const cases = [
    [404, '/v1/health', {}],
    [401, '/v1/rooms', {}],
    [413, START, {}],
    // The upload path alone earns no extra time: sign-in and CSRF come first.
    [401, UPLOAD, {}],
    [403, UPLOAD, { cookie: 'c=1' }],
  ];
  await Promise.all(cases.map(async ([status, path, headers]) => {
    const { socket, closed } = open(server, head('POST', path, { ...headers, 'content-length': 1_000_000 }));
    trickle(socket);
    assert.equal(statusOf(await within(closed)), status, path);
  }));
});

test('a signed-in upload may take longer than other requests', async (t) => {
  const server = await listen(t);
  const { socket, closed, reads } = open(server, head('POST', UPLOAD, { ...SIGNED_IN, 'content-length': 10 }));
  for (let i = 0; i < 10; i += 1) { await delay(SHORT.requestMs / 5); socket.write('x'); }
  const received = await within(reads(/received/));
  assert.equal(statusOf(received), 200);
  assert.match(received, /"received":10/);
  socket.destroy();
  await closed;
});

test('a slow upload still ends at the upload limit', async (t) => {
  const server = await listen(t, { timeouts: { ...SHORT, headersMs: 600, uploadMs: 600 } });
  const { socket, closed } = open(server, head('POST', UPLOAD, { ...SIGNED_IN, 'content-length': 1_000_000 }));
  trickle(socket);
  await within(closed);
});

test('a request that has arrived is not cut off while its answer is being worked on', async (t) => {
  const server = await listen(t, { handleRoomRoute: async ({ response }) => { await delay(SHORT.requestMs * 2); response.end('done'); return true; } });
  const { socket, reads } = open(server, head('GET', '/v1/rooms', SIGNED_IN));
  assert.equal(statusOf(await within(reads(/done/))), 200);
  socket.destroy();
});

test('an upgraded socket outlives every limit', async (t) => {
  const server = await listen(t, { timeouts: { ...SHORT, headersMs: 500, uploadMs: 500, keepAliveMs: 100 } });
  server.on('upgrade', (request, socket) => {
    socket.on('error', () => {});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n');
    socket.on('data', (chunk) => socket.write(chunk));
    socket.on('end', () => socket.end());
  });
  const { socket, reads } = open(server, head('GET', '/v1/stream', { connection: 'Upgrade', upgrade: 'websocket' }));
  await within(reads(/101 Switching/));
  await delay(1_200);
  socket.write('still here');
  await within(reads(/still here/));
  socket.destroy();
});

test('a body over the limit is answered 413, whether its size is declared or not', async (t) => {
  const server = await listen(t);
  const limit = 16 * 1024;
  const post = async (body, { chunked = false } = {}) => {
    const { socket, reads } = open(server, head('POST', START, chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': body.length }));
    socket.write(chunked ? `${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n` : body);
    const received = await within(reads(/\}/));
    socket.destroy();
    return received;
  };
  assert.match(await post('x'.repeat(limit)), /200 OK[^]*"received":16384/);
  assert.match(await post('x'.repeat(limit), { chunked: true }), /200 OK[^]*"received":16384/);
  // Larger than the socket buffers, so an answer that arrives was not lost to a reset.
  for (const size of [limit + 1, 3 * 1024 * 1024]) {
    assert.match(await post('x'.repeat(size)), /413 Payload Too Large[^]*REQUEST_TOO_LARGE/);
    assert.match(await post('x'.repeat(size), { chunked: true }), /413 Payload Too Large[^]*REQUEST_TOO_LARGE/);
  }
});
