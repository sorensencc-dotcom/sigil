// The public listener as `sigil relay up` builds it, with and without
// --trusted-proxy. Only the database and GitHub are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRelayMetrics } from '../metrics.mjs';
import { FLOW_COOKIE, SESSION_COOKIE, hashCookie } from './cookies.mjs';
import { hashInviteToken } from './invites.mjs';
import { createVisitorKey } from './visitor-key.mjs';
import { buildOAuthStack } from './wiring.mjs';

const O = 'https://rooms.test';
const WRAP_KEY = Buffer.alloc(32, 3);
const NOW = Date.parse('2030-01-02T03:04:05.000Z');
const START = '/v1/auth/oauth/github/start';
const PASSKEY = '/v1/auth/passkey/options';
const keyOf = (address) => createVisitorKey({ trustedProxy: 'cloudflare', secret: WRAP_KEY })({ headers: { 'cf-connecting-ip': address } });

// Counts like quota_usage, and knows one person (GitHub user "ada", session
// cookie "ada") who is also the operator, and two invites.
function fakeRepository() {
  const counts = new Map(); const audit = [];
  const invites = { [hashInviteToken('for-guest')]: { invite_id: 'inv_guest', target_human_id: null }, [hashInviteToken('for-self')]: { invite_id: 'inv_self', target_human_id: 'usr_ada' } };
  const at = new Date(NOW).toISOString();
  const client = {
    async query(sql, params) {
      if (/FROM oidc_identities/.test(sql)) return { rows: params[1] === 'ada' ? [{ human_id: 'usr_ada', endpoint_id: 'ep_ada', status: 'active' }] : [] };
      if (/FROM humans/.test(sql)) return { rows: [{ status: 'active' }] };
      if (/FROM endpoints/.test(sql)) return { rows: [{ status: 'active', kind: 'human', owner_id: 'usr_ada' }] };
      if (/FROM room_invites/.test(sql)) return { rows: invites[params[0]] ? [invites[params[0]]] : [] };
      if (/FROM human_sessions/.test(sql)) return { rows: params[0] === hashCookie('ada') ? [{ session_id: params[0], human_id: 'usr_ada', endpoint_id: 'ep_ada', issued_at: at, expires_at: '2031-01-01T00:00:00Z', revoked_at: null, last_seen_at: at, identity_status: 'active', endpoint_kind: 'human', endpoint_status: 'active', human_status: 'active' }] : [] };
      return { rows: [] };
    },
  };
  return {
    audit, counts, pool: client,
    withTransaction: (work) => work(client),
    createHumanSession: async () => ({}),
    recordAuditEvent: async (event) => { audit.push(event); },
    async reserveRateLimit(kind, id, windowStart, limit) {
      const key = `${kind}|${id}|${windowStart}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return { count: counts.get(key), allowed: counts.get(key) <= limit };
    },
    spent: (kind, id) => [...counts].filter(([key]) => key.startsWith(`${kind}|${id}|`)).reduce((sum, [, count]) => sum + count, 0),
  };
}

const github = {
  issuer: 'https://github.com',
  authorizeUrl: ({ state }) => `https://github.test/authorize?state=${state}`,
  exchangeCode: async ({ code }) => ({ user: code }),
  resolveIdentity: async ({ user }) => ({ issuer: 'https://github.com', subject: user, displayName: user }),
};

// The clock stands still, so no test runs over the end of a minute.
async function stack(t, { trustedProxy = null } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const repository = fakeRepository(); const metrics = createRelayMetrics();
  const { listener, refusals } = buildOAuthStack({
    repository, publicOrigin: O, wrapKey: WRAP_KEY, operatorHumanId: 'usr_ada', trustedProxy, metrics, providers: { github },
    ticketStore: { revokeSession() {} }, stream: { closeSession() {} }, roomRouteContext: () => ({}),
  });
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  const agent = new http.Agent({ keepAlive: true, maxSockets: 20 });
  t.after(() => agent.destroy());
  const send = (method, path, { address, headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port: listener.address().port, agent, method, path,
      headers: { origin: O, ...(address === undefined ? {} : { 'cf-connecting-ip': address }), ...headers },
    }, (response) => {
      let text = ''; response.on('data', (chunk) => { text += chunk; }); response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: text }));
    });
    request.on('error', reject);
    request.end(body);
  });
  const many = async (count, method, path, options = () => ({})) => {
    const tally = {};
    for (const { status } of await Promise.all(Array.from({ length: count }, (_, i) => send(method, path, options(i))))) tally[status] = (tally[status] ?? 0) + 1;
    return tally;
  };
  return { send, many, repository, metrics, refusals, minutesLater: (minutes) => t.mock.timers.setTime(NOW + minutes * 60_000) };
}

const cookieOf = (response, name) => [].concat(response.headers['set-cookie'] ?? []).map((cookie) => cookie.split(';')[0]).find((cookie) => cookie.startsWith(`${name}=`) && cookie !== `${name}=`) ?? null;

async function signIn(send, { address, user = 'ada' }) {
  const started = await send('POST', START, { address });
  assert.equal(started.status, 302, started.body);
  const state = new URL(started.headers.location).searchParams.get('state');
  return send('GET', `/v1/auth/oauth/github/callback?state=${state}&code=${user}`, { address, headers: { cookie: cookieOf(started, FLOW_COOKIE) } });
}
const withInvite = (invite, address) => ({ address, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite }) });

test('on: a flood from one address is refused while another address signs in', async (t) => {
  const { send, many, repository } = await stack(t, { trustedProxy: 'cloudflare' });
  assert.deepEqual(await many(300, 'POST', START, () => ({ address: '203.0.113.7' })), { 302: 20, 429: 280 });
  // The refused requests used up nothing others need, and most never reached the database.
  assert.equal(repository.spent('oauth_start', 'global'), 20);
  assert.equal(repository.spent('oauth_start', keyOf('203.0.113.7')), 60);

  const signedIn = await signIn(send, { address: '198.51.100.9' });
  assert.equal(signedIn.status, 302);
  assert.equal(signedIn.headers.location, '/');
  assert.ok(cookieOf(signedIn, SESSION_COOKIE));

  // The flooding address is refused on every route that needs no session.
  const routes = [['GET', '/v1/auth/providers'], ['GET', '/v1/auth/oauth/github/callback'], ['POST', PASSKEY], ['POST', '/v1/auth/passkey/verify'], ['GET', '/v1/connector-oauth/authorize']];
  for (const [method, path] of routes) {
    assert.equal((await send(method, path, { address: '203.0.113.7' })).status, 429, path);
    assert.notEqual((await send(method, path, { address: '198.51.100.9' })).status, 429, path);
  }
  // People who are already signed in from there are not.
  assert.equal((await send('GET', '/v1/auth/me', { address: '203.0.113.7', headers: { cookie: `${SESSION_COOKIE}=ada` } })).status, 200);
});

test('on: changing the address inside one IPv6 /64 does not get around the limit', async (t) => {
  const { many } = await stack(t, { trustedProxy: 'cloudflare' });
  assert.deepEqual(await many(60, 'POST', START, (i) => ({ address: `2001:db8:1:2::${i.toString(16)}` })), { 302: 20, 429: 40 });
  assert.deepEqual(await many(20, 'POST', START, () => ({ address: '2001:db8:1:3::1' })), { 302: 20 });
});

test('on: requests without a usable address share one limit instead of having none', async (t) => {
  const { many } = await stack(t, { trustedProxy: 'cloudflare' });
  assert.deepEqual(await many(60, 'POST', START, (i) => ({ address: i % 2 ? 'nonsense' : undefined })), { 302: 20, 429: 40 });
  assert.deepEqual(await many(5, 'POST', START, () => ({ address: '198.51.100.9' })), { 302: 5 });
});

test('off: a forged CF-Connecting-IP is ignored and the limits are the ones from before the setting', async (t) => {
  const { send, many, repository } = await stack(t);
  const forged = (i) => ({ address: `203.0.113.${i}` });
  // Behind a tunnel these are 60 different people on one socket address: all get in.
  assert.deepEqual(await many(60, 'POST', START, () => ({ address: '203.0.113.7' })), { 302: 60 });
  // The 61st in a minute is refused, as before, and a new address does not help.
  assert.deepEqual(await many(100, 'POST', START, forged), { 429: 100 });
  // Nothing else is limited, however many requests share the socket address.
  assert.deepEqual(await many(1_500, 'GET', '/v1/auth/providers', () => ({})), { 200: 1_500 });
  assert.equal(repository.spent('oauth_start', 'global'), 160);
  assert.deepEqual([...repository.counts.keys()].filter((key) => key.includes('|ip:')), []);
  assert.equal((await send('GET', '/v1/auth/me', { headers: { cookie: `${SESSION_COOKIE}=ada` } })).status, 200);
});

test('on: what a visitor is refused for uses up no shared quota, and a --self invite still works', async (t) => {
  const { send, many, repository } = await stack(t, { trustedProxy: 'cloudflare' });
  const address = '203.0.113.7';
  await many(20, 'POST', START, () => ({ address }));
  assert.equal((await send('POST', START, withInvite('for-guest', address))).status, 429);
  assert.equal(repository.spent('invite', 'inv_guest'), 0);
  assert.equal(repository.spent('oauth_start', 'global'), 20);
  assert.equal((await send('POST', START, withInvite('for-self', address))).status, 302);

  // Guessing invites: 20 tries a minute, then refused without looking the invite up.
  const guesser = '203.0.113.8';
  assert.deepEqual(await many(25, 'POST', START, (i) => withInvite(`guess-${i}`, guesser)), { 302: 20, 429: 5 });
  assert.equal(repository.spent('oauth_start', 'global'), 20);
  // One invite still allows only ten starts a minute, whoever they come from.
  assert.deepEqual(await many(12, 'POST', START, (i) => withInvite('for-guest', `198.51.100.${i}`)), { 302: 10, 429: 2 });
});

for (const path of [START, PASSKEY]) {
  test(`on: one address may hold 50 unfinished sign-ins (${path})`, async (t) => {
    const { send, many, repository, minutesLater } = await stack(t, { trustedProxy: 'cloudflare' });
    const options = () => ({ address: '203.0.113.7' });
    const ok = path === START ? 302 : 200;
    assert.deepEqual(await many(20, 'POST', path, options), { [ok]: 20 });
    minutesLater(1);
    assert.deepEqual(await many(20, 'POST', path, options), { [ok]: 20 });
    minutesLater(2);
    assert.deepEqual(await many(15, 'POST', path, options), { [ok]: 10, 503: 5 });
    assert.equal(repository.spent('oauth_start', 'global'), 50);
    assert.equal((await send('POST', path, { address: '198.51.100.9' })).status, ok);
    minutesLater(20);
    assert.equal((await send('POST', path, options())).status, ok);
  });
}

test('refusals are audited once per address and reason, with a count and without the address', async (t) => {
  const { send, many, repository, metrics, refusals, minutesLater } = await stack(t, { trustedProxy: 'cloudflare' });
  const [flooder, guest] = ['203.0.113.7', '198.51.100.9'];
  for (const minute of [0, 1, 2]) { minutesLater(minute); await many(20, 'POST', START, () => ({ address: flooder })); }
  await many(70, 'POST', START, () => ({ address: flooder }));
  assert.match((await send('POST', START, withInvite('nobody-has-this', guest))).headers.location, /error=invite_expired/);
  assert.match((await signIn(send, { address: guest, user: 'stranger' })).headers.location, /error=invite_required/);
  await signIn(send, { address: guest });
  await refusals.flush();

  const rows = repository.audit.filter((event) => event.eventType === 'public_listener.refused');
  assert.deepEqual(rows.map((row) => [row.subjectId, row.reason, row.payload.count]), [
    [keyOf(flooder), 'FLOW_CAP', 10], [keyOf(flooder), 'RATE_LIMITED', 70], [keyOf(guest), 'invite_expired', 1], [keyOf(guest), 'invite_required', 1],
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /203\.0\.113|198\.51\.100/);
  assert.deepEqual(metrics.snapshot().counters, {
    'sigil_public_rate_limited_total{limit=oauth_start_visitor}': 40,
    'sigil_public_rate_limited_total{limit=visitor}': 30,
    'sigil_sign_in_total{method=github,outcome=invite_expired}': 1,
    'sigil_sign_in_total{method=github,outcome=invite_required}': 1,
    'sigil_sign_in_total{method=github,outcome=login}': 1,
  });
});

test('off: refusals are audited without an address', async (t) => {
  const { send, many, repository, refusals } = await stack(t);
  await many(65, 'POST', START, () => ({ address: '203.0.113.7' }));
  await send('POST', START, withInvite('nobody-has-this', '203.0.113.7'));
  await refusals.flush();
  assert.deepEqual(repository.audit.map((row) => [row.subjectId, row.reason, row.payload.count]), [['ip:unknown', 'RATE_LIMITED', 5], ['ip:unknown', 'invite_expired', 1]]);
});

test('sign-in and form routes take at most 16 KiB', async (t) => {
  const { send } = await stack(t);
  const signedIn = { cookie: `${SESSION_COOKIE}=ada`, 'x-sigil-csrf': '1' };
  const form = (bytes) => `return_to=${'x'.repeat(bytes - 'return_to='.length)}`;
  const limit = 16 * 1024;
  assert.equal((await send('POST', START, { body: form(limit) })).status, 302);

  const options = await send('POST', PASSKEY);
  assert.equal((await send('POST', '/v1/auth/passkeys/register/options', { headers: signedIn })).status, 200);
  const cases = [
    [START, limit, {}],
    ['/v1/auth/passkey/verify', limit, { cookie: cookieOf(options, '__Host-sigil_passkey') }],
    ['/v1/auth/passkeys/register', limit, signedIn],
    ['/v1/auth/identities/remove', 4_096, signedIn],
    ['/v1/connector-oauth/authorize', limit, signedIn],
  ];
  for (const [path, bytes, headers] of cases) {
    assert.equal((await send('POST', path, { headers, body: form(bytes + 1) })).status, 413, path);
  }
});
