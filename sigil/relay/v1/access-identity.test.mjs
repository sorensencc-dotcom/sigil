import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createJwksCache } from './oidc-client.mjs';
import { createReplyIngress } from './reply-ingress.mjs';
import { ACCESS_ENV, createAccessMatcher, createAccessVerifier, createIngressMatcher, loadIngressAccessConfig } from './access-identity.mjs';

const TEAM = 'https://acme.cloudflareaccess.com';
const AUD = 'a'.repeat(64);
const TORQUE_CLIENT = 'torqueclientid0000000000000000ab.access';
const OTHER_CLIENT = 'otherclientid00000000000000000cd.access';
const NOW = new Date('2026-12-26T23:00:00Z');
const nowSeconds = Math.floor(NOW.getTime() / 1000);

const signing = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const stranger = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = (pair, kid) => ({ ...pair.publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' });
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

function sign(claims = {}, { key = signing.privateKey, header = {} } = {}) {
  const head = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT', ...header });
  const body = b64({ type: 'app', aud: [AUD], exp: nowSeconds + 600, iat: nowSeconds - 5, iss: TEAM, common_name: TORQUE_CLIENT, sub: '', ...claims });
  const signature = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url');
  return `${head}.${body}.${signature}`;
}

function setup({ keys = [jwk(signing, 'k1')], fetchError = null } = {}) {
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(url);
    if (fetchError) throw fetchError;
    return { ok: true, json: async () => ({ keys: [...keys] }) };
  };
  const verify = createAccessVerifier({ teamDomain: TEAM, audience: AUD, jwksCache: createJwksCache({ fetchImpl, missCooldownMs: 60_000 }), now: () => NOW });
  const warnings = [];
  const bots = new Map([[TORQUE_CLIENT, 'torque'], [OTHER_CLIENT, 'other']]);
  const access = createAccessMatcher({ verify, bots, logger: { warn: (entry) => warnings.push(entry) } });
  return { verify, access, fetched, warnings };
}

test('a valid service-token assertion names its client ID, from the team certs URL only', async () => {
  const { verify, access, fetched } = setup();
  assert.deepEqual(await verify(sign()), { ok: true, clientId: TORQUE_CLIENT });
  assert.deepEqual(await access(sign()), { kind: 'bot', botId: 'torque', tokenId: null, via: 'access' });
  // aud may also be a single string.
  assert.equal((await verify(sign({ aud: AUD }))).ok, true);
  assert.deepEqual(fetched, [`${TEAM}/cdn-cgi/access/certs`]);
  // A jku or x5u in the header never changes where keys come from.
  await verify(sign({}, { header: { jku: 'https://evil.example/keys' } }));
  assert.deepEqual(fetched, [`${TEAM}/cdn-cgi/access/certs`]);
});

test('every bad assertion is refused with its reason, and none names a bot', async () => {
  const { verify, access, warnings } = setup();
  const forgedBody = sign().split('.');
  forgedBody[1] = b64({ type: 'app', aud: [AUD], exp: nowSeconds + 600, iss: TEAM, common_name: OTHER_CLIENT, sub: '' });
  const unsigned = `${b64({ alg: 'none', kid: 'k1' })}.${b64({ type: 'app', aud: [AUD], exp: nowSeconds + 600, iss: TEAM, common_name: TORQUE_CLIENT, sub: '' })}.`;
  const hmacKey = Buffer.from(JSON.stringify(jwk(signing, 'k1')));
  const hsHead = b64({ alg: 'HS256', kid: 'k1' });
  const hsBody = b64({ type: 'app', aud: [AUD], exp: nowSeconds + 600, iss: TEAM, common_name: TORQUE_CLIENT, sub: '' });
  const hs256 = `${hsHead}.${hsBody}.${crypto.createHmac('sha256', hmacKey).update(`${hsHead}.${hsBody}`).digest('base64url')}`;
  const cases = [
    [undefined, 'missing'],
    ['', 'missing'],
    ['not-a-jwt', 'malformed'],
    ['a.b.c.d', 'malformed'],
    [`${'x'.repeat(9000)}.a.b`, 'malformed'],
    [unsigned, 'malformed'],
    [hs256, 'alg'],
    [sign({}, { header: { crit: ['exp'] } }), 'alg'],
    [sign({}, { key: stranger.privateKey }), 'signature'],
    [forgedBody.join('.'), 'signature'],
    [sign({}, { header: { kid: 'k_unknown' } }), 'unknown_key'],
    [sign({ iss: 'https://other.cloudflareaccess.com' }), 'issuer'],
    [sign({ iss: `${TEAM}/` }), 'issuer'],
    [sign({ aud: ['b'.repeat(64)] }), 'audience'],
    [sign({ aud: undefined }), 'audience'],
    [sign({ exp: nowSeconds }), 'expired'],
    [sign({ exp: nowSeconds - 1 }), 'expired'],
    [sign({ exp: String(nowSeconds + 600) }), 'expired'],
    [sign({ iat: nowSeconds + 3600 }), 'not_yet_valid'],
    [sign({ nbf: nowSeconds + 3600 }), 'not_yet_valid'],
    [sign({ type: 'org' }), 'type'],
    // A person's Access login: it has a sub and an email.
    [sign({ sub: 'user-uuid', email: 'someone@example.com', common_name: undefined }), 'not_service_token'],
    [sign({ sub: 'user-uuid' }), 'not_service_token'],
    [sign({ common_name: '' }), 'not_service_token'],
  ];
  for (const [assertion, reason] of cases) {
    assert.deepEqual(await verify(assertion), { ok: false, reason }, String(assertion).slice(0, 60));
    assert.equal(await access(assertion), null, reason);
  }
  // A valid assertion for a client ID that the config does not list.
  assert.equal(await access(sign({ common_name: 'unlisted.access' })), null);
  assert.equal(warnings.at(-1).reason, 'unknown_client');
  // No log line carries the assertion or a client ID.
  for (const entry of warnings) assert.deepEqual(Object.keys(entry).sort(), ['event', 'reason']);
});

test('a client ID mapped to another bot acts only as that bot', async () => {
  const { access } = setup();
  assert.equal((await access(sign({ common_name: OTHER_CLIENT }))).botId, 'other');
});

test('a rotated key is fetched once on an unknown kid; a JWKS outage throws instead of authenticating', async () => {
  const keys = [jwk(signing, 'k1')];
  const { verify, fetched } = setup({ keys });
  assert.equal((await verify(sign())).ok, true);
  keys.push(jwk(stranger, 'k2'));
  assert.equal((await verify(sign({}, { key: stranger.privateKey, header: { kid: 'k2' } }))).ok, true);
  assert.equal(fetched.length, 2);
  // Within the cooldown, a made-up kid costs no further fetch.
  assert.equal((await verify(sign({}, { header: { kid: 'k3' } }))).reason, 'unknown_key');
  assert.equal(fetched.length, 2);
  const down = setup({ fetchError: new Error('offline') });
  await assert.rejects(down.verify(sign()));
});

test('config: all three variables or none, and nothing malformed', () => {
  const good = { [ACCESS_ENV.teamDomain]: TEAM, [ACCESS_ENV.audience]: AUD, [ACCESS_ENV.bots]: `${TORQUE_CLIENT}=torque, ${OTHER_CLIENT}=other` };
  assert.equal(loadIngressAccessConfig({}), null);
  const loaded = loadIngressAccessConfig(good);
  assert.equal(loaded.teamDomain, TEAM);
  assert.deepEqual([...loaded.bots], [[TORQUE_CLIENT, 'torque'], [OTHER_CLIENT, 'other']]);
  for (const bad of [
    { [ACCESS_ENV.teamDomain]: TEAM },
    { ...good, [ACCESS_ENV.audience]: '' },
    { ...good, [ACCESS_ENV.teamDomain]: 'http://acme.cloudflareaccess.com' },
    { ...good, [ACCESS_ENV.teamDomain]: `${TEAM}/` },
    { ...good, [ACCESS_ENV.teamDomain]: 'https://acme.example.com' },
    { ...good, [ACCESS_ENV.audience]: 'short' },
    { ...good, [ACCESS_ENV.bots]: 'torque' },
    { ...good, [ACCESS_ENV.bots]: '=torque' },
    { ...good, [ACCESS_ENV.bots]: `${TORQUE_CLIENT}=` },
    { ...good, [ACCESS_ENV.bots]: `${TORQUE_CLIENT}=a,${TORQUE_CLIENT}=b` },
  ]) assert.throws(() => loadIngressAccessConfig(bad), { code: 'INGRESS_ACCESS_CONFIG_INVALID' });
});

// The ingress with the real matcher: what reaches the gates and the limits.
async function ingress(t) {
  const { access } = setup();
  const seen = { gate: [], board: [], limits: [] };
  const replyToken = async (bearer) => (bearer === 'fwr_good' ? { kind: 'bot', botId: 'grokbot', tokenId: 'frt_1' } : bearer === 'fwr_canary' ? { kind: 'canary', botId: 'grokbot', tokenId: 'frt_2' } : null);
  const ok = (list) => async ({ response, matched }) => { list.push(matched.botId); response.writeHead(200, { 'content-type': 'application/json' }).end('{}'); };
  const { server } = createReplyIngress({
    gate: ok(seen.gate), readGate: ok(seen.gate), boardGate: ok(seen.board), logger: null,
    match: createIngressMatcher({ replyToken, access }),
    perBotLimiter: async ({ botId }) => { seen.limits.push(botId); return { allowed: true }; },
    repository: { recordAuditEvent: async () => {} },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const send = async (method, path, headers = {}) => (await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method, headers: { ...headers, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) }, body: method === 'POST' ? '{"text":"hi"}' : undefined,
  })).status;
  return { send, seen };
}

test('ingress: an Access assertion alone opens the board, read and reply routes as its bot', async (t) => {
  const { send, seen } = await ingress(t);
  const headers = { 'cf-access-jwt-assertion': sign() };
  assert.equal(await send('GET', '/v1/boards/b1/cards/c1', headers), 200);
  assert.equal(await send('POST', '/v1/boards/b1/cards/c1/comments', headers), 200);
  assert.equal(await send('GET', '/v1/rooms/r1/invocations/i1/thread', headers), 200);
  assert.equal(await send('POST', '/v1/rooms/r1/replies', headers), 200);
  assert.deepEqual(seen.board, ['torque', 'torque']);
  assert.deepEqual(seen.gate, ['torque', 'torque']);
  // The per-bot reply limit is charged to the Access bot (boards charge their own).
  assert.deepEqual(seen.limits, ['torque', 'torque']);
});

test('ingress: bearer calls keep the reply-token path, and nothing else gets in', async (t) => {
  const { send, seen } = await ingress(t);
  const assertion = sign();
  assert.equal(await send('GET', '/v1/boards/b1/cards/c1', { authorization: 'Bearer fwr_good' }), 200);
  // Cloudflare adds an assertion to every request it lets through; a bearer still wins.
  assert.equal(await send('GET', '/v1/boards/b1/cards/c1', { authorization: 'Bearer fwr_good', 'cf-access-jwt-assertion': assertion }), 200);
  assert.deepEqual(seen.board, ['grokbot', 'grokbot']);
  // A bad or canary bearer never falls through to a valid assertion.
  for (const authorization of ['Bearer fwr_bad', 'Bearer fwr_canary', 'Bearer ', 'Basic x']) {
    assert.equal(await send('GET', '/v1/boards/b1/cards/c1', { authorization, 'cf-access-jwt-assertion': assertion }), 401, authorization);
  }
  // No credential, the raw Access headers, or a bad assertion: 401.
  assert.equal(await send('GET', '/v1/boards/b1/cards/c1'), 401);
  assert.equal(await send('GET', '/v1/boards/b1/cards/c1', { 'cf-access-client-id': TORQUE_CLIENT, 'cf-access-client-secret': 'x' }), 401);
  for (const bad of [sign({ exp: nowSeconds - 1 }), sign({ aud: ['b'.repeat(64)] }), sign({}, { key: stranger.privateKey })]) {
    assert.equal(await send('POST', '/v1/boards/b1/cards/c1/comments', { 'cf-access-jwt-assertion': bad }), 401);
  }
  assert.deepEqual(seen.board, ['grokbot', 'grokbot']);
});
