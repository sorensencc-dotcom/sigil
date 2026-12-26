// Who may read the operator's admin lists, through the real cookie listener
// with a stub session and no database. The refusal tests walk ADMIN_ROUTES, so
// a new admin route is covered without a new test. The queries run in
// admin-routes.pg.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicListener } from './public-listener.mjs';
import { ADMIN_LIST_MAX, ADMIN_ROUTES, handleAdminRoute } from './admin-routes.mjs';

const ORIGIN = 'https://rooms.example.com';
const OP = 'usr_op';
const OPERATOR = { endpoint_id: 'ep_op', human_id: OP };
const KINDS = { ep_op: 'human', ep_manager: 'human', ep_agent: 'agent', ep_system: 'system' };

// `found` is how many rows every query finds.
async function start(t, { principal, operatorHumanId, found = 1 }) {
  const queries = [];
  const repository = {
    lookupTrustedEndpoint: async (id) => (KINDS[id] ? { endpoint_id: id, kind: KINDS[id] } : null),
    pool: { query: async (sql) => { queries.push(sql); return { rows: Array.from({ length: found }, () => ({})) }; } },
  };
  const server = createPublicListener({
    publicOrigin: ORIGIN,
    authenticateCookie: async () => principal,
    handleAdminRoute: (context) => handleAdminRoute({ ...context, operatorHumanId }),
    roomRouteContext: () => ({ repository }),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const send = async (method, path) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { origin: ORIGIN, 'x-sigil-csrf': '1' } });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  return { queries, send };
}

async function assertEveryRouteAnswers(t, setup, status, code) {
  const { queries, send } = await start(t, setup);
  for (const { method, path } of ADMIN_ROUTES) {
    const res = await send(method, path);
    assert.deepEqual([res.status, res.body.code], [status, code], `${method} ${path}`);
  }
  assert.deepEqual(queries, [], 'a refused request must not reach a query');
}

test('the operator reads the humans, identities, sessions, rooms and invites lists', async (t) => {
  const { send } = await start(t, { principal: OPERATOR, operatorHumanId: OP });
  for (const name of ['humans', 'identities', 'sessions', 'rooms', 'invites']) {
    const res = await send('GET', `/v1/admin/${name}`);
    assert.deepEqual([res.status, res.body.code, res.body.items?.length, res.body.truncated], [200, 'OK', 1, false], name);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
});

test('a human who is not the operator gets 403 on every admin route', async (t) => {
  const principal = { endpoint_id: 'ep_manager', human_id: 'usr_manager' };
  await assertEveryRouteAnswers(t, { principal, operatorHumanId: OP }, 403, 'ROUTE_NOT_AUTHORIZED');
});

test('a request without a session gets 401 on every admin route', async (t) => {
  await assertEveryRouteAnswers(t, { principal: null, operatorHumanId: OP }, 401, 'UNAUTHENTICATED');
});

test('the operator\'s agent, a system endpoint and an unknown endpoint get 403, though they carry the operator\'s human id', async (t) => {
  for (const endpointId of ['ep_agent', 'ep_system', 'ep_gone']) {
    await assertEveryRouteAnswers(t, { principal: { endpoint_id: endpointId, human_id: OP }, operatorHumanId: OP }, 403, 'ROUTE_NOT_AUTHORIZED');
  }
});

test('with no operator configured everyone gets 403, also a session whose human id is just as empty', async (t) => {
  for (const unset of [undefined, null, '']) {
    await assertEveryRouteAnswers(t, { principal: OPERATOR, operatorHumanId: unset }, 403, 'ROUTE_NOT_AUTHORIZED');
    await assertEveryRouteAnswers(t, { principal: { endpoint_id: 'ep_op', human_id: unset }, operatorHumanId: unset }, 403, 'ROUTE_NOT_AUTHORIZED');
  }
});

test('writes and unknown admin paths are 404, for the operator too', async (t) => {
  const { queries, send } = await start(t, { principal: OPERATOR, operatorHumanId: OP });
  const cases = [
    ['POST', '/v1/admin/humans'], ['PUT', '/v1/admin/rooms'], ['DELETE', '/v1/admin/sessions'],
    ['GET', '/v1/admin'], ['GET', '/v1/admin/'], ['GET', '/v1/admin/keys'], ['GET', '/v1/admin/humans/'], ['GET', '/v1/admin/humans/usr_op'],
  ];
  for (const [method, path] of cases) assert.equal((await send(method, path)).status, 404, `${method} ${path}`);
  assert.deepEqual(queries, []);
});

test('a longer list is cut at the limit and says so', async (t) => {
  const answer = async (found) => {
    const { send } = await start(t, { principal: OPERATOR, operatorHumanId: OP, found });
    const { body } = await send('GET', '/v1/admin/humans');
    return [body.items.length, body.truncated];
  };
  assert.deepEqual(await answer(ADMIN_LIST_MAX), [ADMIN_LIST_MAX, false]);
  assert.deepEqual(await answer(ADMIN_LIST_MAX + 1), [ADMIN_LIST_MAX, true]);
});
