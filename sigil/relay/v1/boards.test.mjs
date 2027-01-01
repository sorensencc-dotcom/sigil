// Board routing on all three listeners. No database: rules that need one are in
// boards.pg.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { matchBoardRoute, createBoardIngressGate } from './boards.mjs';
import { createBoardWakeDispatcher } from './board-wakes.mjs';
import { createReplyIngress } from './reply-ingress.mjs';
import { isBrowserRoute } from './browser-cors.mjs';
import { matchPublicRoute, createPublicListener } from './oauth/public-listener.mjs';

const CARD = '/v1/boards/b1/cards/c1';
const HUMAN_ONLY = ['/v1/boards', '/v1/boards/b1/update', '/v1/boards/b1/archive', '/v1/boards/b1/members', '/v1/boards/b1/members/ep_1/remove', `${CARD}/decision/pick`, '/v1/boards/b1/wakes/bwake_1/redeliver'];

test('the ingress never offers the owner-only writes', () => {
  for (const path of HUMAN_ONLY) {
    assert.ok(matchBoardRoute('POST', path), path);
    assert.equal(matchBoardRoute('POST', path, { ingress: true }), null, path);
  }
  assert.ok(matchBoardRoute('DELETE', '/v1/boards/b1'));
  assert.equal(matchBoardRoute('DELETE', '/v1/boards/b1', { ingress: true }), null);
  for (const path of ['/v1/boards/b1/cards', `${CARD}/move`, `${CARD}/update`, `${CARD}/comments`, `${CARD}/links`, `${CARD}/decision`]) {
    assert.ok(matchBoardRoute('POST', path, { ingress: true }), path);
  }
});

test('owner wake routes stay off the ingress, and redeliver names the wake', () => {
  assert.equal(matchBoardRoute('GET', '/v1/boards/b1/wakes')?.name, 'board.wakes_list');
  assert.equal(matchBoardRoute('POST', '/v1/boards/b1/wakes/bwake_1/redeliver')?.name, 'board.wake_redeliver');
  assert.equal(matchBoardRoute('POST', '/v1/boards/b1/wakes/bwake_1/redeliver')?.wakeId, 'bwake_1');
  assert.equal(matchBoardRoute('GET', '/v1/boards/b1/wakes', { ingress: true }), null);
  assert.equal(matchBoardRoute('POST', '/v1/boards/b1/wakes/bwake_1/redeliver', { ingress: true }), null);
});

test('inbox routes match on every listener, with ack-through ahead of item ack', () => {
  assert.equal(matchBoardRoute('GET', '/v1/boards/b1/inbox')?.name, 'board.inbox_list');
  assert.equal(matchBoardRoute('POST', '/v1/boards/b1/inbox/ack-through')?.name, 'board.inbox_ack_through');
  assert.equal(matchBoardRoute('POST', '/v1/boards/b1/inbox/binb_1/ack')?.name, 'board.inbox_ack');
  assert.equal(matchBoardRoute('POST', '/v1/boards/b1/inbox/bwake_1/ack')?.name, 'board.inbox_ack');
  assert.equal(matchBoardRoute('GET', '/v1/boards/b1/inbox', { ingress: true })?.name, 'board.inbox_list');
  assert.equal(matchBoardRoute('POST', '/v1/boards/b1/inbox/ack-through', { ingress: true })?.name, 'board.inbox_ack_through');
  assert.equal(matchBoardRoute('POST', '/v1/boards/b1/inbox/binb_1/ack', { ingress: true })?.name, 'board.inbox_ack');
  assert.equal(matchBoardRoute('POST', '/v1/boards/b1/inbox/ack-through')?.itemId, undefined);
  assert.equal(matchBoardRoute('POST', '/v1/boards/b1/inbox/binb_1/ack')?.itemId, 'binb_1');
});

test('only exact board paths match', () => {
  for (const [method, path] of [
    ['DELETE', CARD], ['POST', CARD], ['GET', `${CARD}/`], ['GET', `${CARD}/move`], ['GET', '/v1/boards/'], ['GET', '/v1/boardsx'],
    ['GET', '/v1/boards/a%2fb'], ['GET', '/v1/boards/%2e%2e'], ['GET', '/v1/boards/%zz'], ['GET', '/v1/boards/%00'],
  ]) assert.equal(matchBoardRoute(method, path), null, `${method} ${path}`);
});

test('the cookie listener and browser CORS know the board routes', () => {
  assert.equal(matchPublicRoute('GET', '/v1/boards'), 'boards');
  assert.equal(matchPublicRoute('POST', `${CARD}/decision/pick`), 'boards');
  assert.equal(matchPublicRoute('DELETE', '/v1/boards/b1'), 'boards');
  assert.equal(matchPublicRoute('DELETE', CARD), null);
  assert.equal(matchPublicRoute('GET', '/v1/boardsfoo'), null);
  assert.equal(isBrowserRoute(`${CARD}/move`), true);
  assert.equal(isBrowserRoute('/v1/boardsfoo'), false);
});

async function ingress(t, options) {
  const { server } = createReplyIngress({
    gate: async ({ response }) => { response.writeHead(200).end('{}'); }, perBotLimiter: async () => ({ allowed: true }),
    match: async (bearer) => (bearer === 'good' ? { kind: 'bot', botId: 'bot' } : null), logger: null, ...options,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return (method, path, { token = 'good', type = 'application/json' } = {}) => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(method === 'POST' ? { 'content-type': type } : {}) }, body: method === 'POST' ? '{"a":1}' : undefined,
  });
}

test('ingress: a board call needs a token, a gate and JSON, and skips the reply limit', async (t) => {
  const seen = [];
  const boardGate = async ({ response, parsedUrl, readBody, matched }) => {
    seen.push([parsedUrl.pathname + parsedUrl.search, await readBody(), matched.botId]);
    response.writeHead(200).end('{}');
  };
  const send = await ingress(t, { boardGate, perBotLimiter: async () => ({ allowed: false }) });
  assert.equal((await send('GET', '/v1/boards?x=1')).status, 200);
  assert.equal((await send('POST', '/v1/boards/b1/cards')).status, 200);
  assert.deepEqual(seen, [['/v1/boards?x=1', '', 'bot'], ['/v1/boards/b1/cards', '{"a":1}', 'bot']]);
  assert.equal((await send('GET', '/v1/boards', { token: 'bad' })).status, 401);
  assert.equal((await send('POST', '/v1/boards/b1/cards', { type: 'text/plain' })).status, 415);
  for (const path of HUMAN_ONLY) assert.equal((await send('POST', path)).status, 404, path);
  assert.equal(seen.length, 2);
  const without = await ingress(t, {});
  assert.equal((await without('GET', '/v1/boards')).status, 404);
});

test('ingress: board polling cannot use up the reply allowance', async (t) => {
  const send = await ingress(t, { ratePerMinute: 1, now: () => new Date('2026-12-23T12:00:00Z'), boardGate: async ({ response }) => { response.writeHead(200).end('{}'); } });
  assert.equal((await send('GET', '/v1/boards')).status, 200);
  assert.equal((await send('GET', '/v1/boards')).status, 429);
  assert.equal((await send('POST', '/v1/rooms/r1/replies')).status, 200);
});

test('the board gate refuses the shared token, unknown bots and disabled bots', async () => {
  const gate = createBoardIngressGate({ repository: { lookupFloorWardenBot: async (id) => (id === 'off' ? { endpoint_id: 'ep', status: 'disabled' } : null) } });
  for (const matched of [{ kind: 'global' }, { botId: 'gone' }, { botId: 'off' }, null]) {
    let status;
    await gate({ request: { method: 'GET' }, response: { writeHead(code) { status = code; }, end() {} }, requestId: 'r', parsedUrl: new URL('http://x/v1/boards'), now: new Date(), readBody: async () => '', matched });
    assert.equal(status, 401);
  }
});

test('an agent wake is refused, never silently dropped, while the relay cannot deliver it', async () => {
  const dispatch = createBoardWakeDispatcher({ repository: {}, registry: null });
  assert.deepEqual(await dispatch({ wake: {}, actor: { kind: 'agent' } }), { status: 'refused', reason: 'agent_delivery_unavailable' });
});

test('the cookie listener gives boards the session principal, behind the CSRF check', async (t) => {
  const seen = [];
  const server = createPublicListener({
    publicOrigin: 'https://rooms.example', authenticateCookie: async (request) => (request.headers.cookie ? { endpoint_id: 'ep_op', session_id: 'sess_1' } : null),
    handleRoomRoute: async () => { throw new Error('wrong handler'); },
    handleBoardRoute: async ({ response, principal }) => { seen.push(principal.session_id); response.writeHead(200).end('{}'); return true; },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const send = async (method, headers) => (await fetch(`http://127.0.0.1:${server.address().port}${CARD}/move`.replace(method === 'GET' ? '/move' : '', ''), { method, headers })).status;
  assert.equal(await send('GET', {}), 401);
  assert.equal(await send('GET', { cookie: 'a=b' }), 200);
  assert.equal(await send('POST', { cookie: 'a=b' }), 403);
  assert.equal(await send('POST', { cookie: 'a=b', origin: 'https://rooms.example', 'x-sigil-csrf': '1' }), 200);
  assert.deepEqual(seen, ['sess_1', 'sess_1']);
});
