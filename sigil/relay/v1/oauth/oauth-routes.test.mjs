import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPublicListener } from './public-listener.mjs';
import { createOAuthRoutes } from './oauth-routes.mjs';
import { createFlowStore } from './flow-store.mjs';
import { hashCookie, SESSION_COOKIE, FLOW_COOKIE } from './cookies.mjs';

const O = 'https://sigil.test';
const OPERATOR = 'usr_operator';
const NOW = new Date('2030-01-02T03:04:05.000Z');

async function harness(t, { providerOverrides = {}, invites = {}, limits = {}, repoOverrides = {}, principal = null, completeLoginImpl = null, streamOverrides = {} } = {}) {
  const calls = { authorizeUrl: 0, audit: [], pool: [], closeSession: [], revokeSession: [], reserve: [], login: [] };
  const provider = {
    authorizeUrl({ state, codeChallenge, redirectUri }) {
      calls.authorizeUrl += 1;
      return `https://github.test/authorize?state=${state}&code_challenge=${codeChallenge}&code_challenge_method=S256&redirect_uri=${encodeURIComponent(redirectUri)}`;
    },
    async exchangeCode() { return { accessToken: 'tok' }; },
    async resolveIdentity() { return { issuer: 'https://github.com', subject: '1', displayName: 'G1' }; },
    ...providerOverrides,
  };
  const repository = {
    withTransaction: async (fn) => fn({ query: async () => ({ rows: [] }) }),
    reserveRateLimit: async (kind, id, windowStart, limit) => {
      calls.reserve.push({ kind, id, windowStart, limit });
      return { allowed: !limits[kind] };
    },
    recordAuditEvent: async (event) => { calls.audit.push(event); },
    pool: {
      query: async (sql, params) => {
        calls.pool.push({ sql, params });
        if (/FROM room_invites/.test(sql)) {
          const row = invites[params[0]];
          return { rows: row ? [row] : [] };
        }
        return { rows: [] };
      },
    },
    ...repoOverrides,
  };
  const flowStore = createFlowStore({ now: () => NOW });
  const routes = createOAuthRoutes({
    repository,
    providers: { github: provider },
    flowStore,
    ticketStore: { revokeSession: (id) => calls.revokeSession.push(id) },
    stream: { closeSession: (id) => calls.closeSession.push(id), ...streamOverrides },
    publicOrigin: O,
    wrapKey: Buffer.alloc(32),
    operatorHumanId: OPERATOR,
    now: () => NOW,
    readBody: async (request) => { let raw = ''; for await (const c of request) raw += c; return raw; },
    completeLoginImpl: completeLoginImpl ?? (async (args) => { calls.login.push(args); return { outcome: 'login', human_id: 'usr_g', endpoint_id: 'ep_g' }; }),
    authenticateCookie: async () => principal,
  });
  const server = createPublicListener({
    publicOrigin: O,
    authenticateCookie: async () => principal,
    ...routes,
    handleRoomRoute: async () => false,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const port = server.address().port;
  const send = (method, path, { headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let data = ''; res.on('data', (c) => (data += c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
  return { calls, flowStore, send, repository };
}

const startHeaders = { origin: O, 'content-type': 'application/json' };
const startBody = (invite) => JSON.stringify(invite ? { invite } : {});
const cookieOf = (res, name) => {
  const header = [].concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith(`${name}=`));
  return header ? header.split(';')[0].slice(name.length + 1) : null;
};

test('start rejects a foreign Origin, a missing Origin, and cross-site fetch metadata', async (t) => {
  const h = await harness(t);
  for (const headers of [{ origin: 'https://evil.test' }, {}, { origin: O, 'sec-fetch-site': 'cross-site' }]) {
    const res = await h.send('POST', '/v1/auth/oauth/github/start', { headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
    assert.equal(res.status, 403);
    assert.equal(res.headers['set-cookie'], undefined);
  }
  assert.equal(h.calls.authorizeUrl, 0);
});

test('start: unknown provider is 404 and a missing database is 501', async (t) => {
  const h = await harness(t);
  assert.equal((await h.send('POST', '/v1/auth/oauth/nope/start', { headers: startHeaders, body: '{}' })).status, 404);
  const noDb = await harness(t, { repoOverrides: { withTransaction: undefined } });
  assert.equal((await noDb.send('POST', '/v1/auth/oauth/github/start', { headers: startHeaders, body: '{}' })).status, 501);
});

test('start with a bad invite redirects to invite_expired without contacting the provider', async (t) => {
  const h = await harness(t);
  const res = await h.send('POST', '/v1/auth/oauth/github/start', { headers: startHeaders, body: startBody('nope') });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/login?error=invite_expired');
  assert.equal(h.calls.authorizeUrl, 0);
});

test('start OK redirects to the provider with S256 and sets the flow cookie for 600 s', async (t) => {
  const h = await harness(t);
  const res = await h.send('POST', '/v1/auth/oauth/github/start', { headers: startHeaders, body: '{}' });
  assert.equal(res.status, 302);
  assert.match(res.headers.location, /code_challenge_method=S256/);
  assert.match(res.headers.location, /redirect_uri=https%3A%2F%2Fsigil\.test%2Fv1%2Fauth%2Foauth%2Fgithub%2Fcallback/);
  const cookie = [].concat(res.headers['set-cookie']).find((c) => c.startsWith('__Host-sigil_oauth='));
  assert.ok(cookie);
  assert.match(cookie, /Max-Age=600/);
});

test('start with a form-encoded invite stores the token on the flow', async (t) => {
  const { hashInviteToken } = await import('./invites.mjs');
  const h = await harness(t, { invites: { [hashInviteToken('tok1')]: { invite_id: 'inv_1', target_human_id: null } } });
  const res = await h.send('POST', '/v1/auth/oauth/github/start', { headers: { origin: O, 'content-type': 'application/x-www-form-urlencoded' }, body: 'invite=tok1' });
  assert.equal(res.status, 302);
  assert.ok(h.calls.reserve.some((r) => r.kind === 'invite' && r.id === 'inv_1' && r.limit === 10));
  const flow = h.flowStore.take(cookieOf(res, FLOW_COOKIE));
  assert.equal(flow.inviteId, 'tok1');
});

async function startFlow(h) {
  const res = await h.send('POST', '/v1/auth/oauth/github/start', { headers: startHeaders, body: '{}' });
  const cookie = cookieOf(res, FLOW_COOKIE);
  const state = new URL(res.headers.location).searchParams.get('state');
  return { cookie, state };
}

test('callback without a valid flow is denied and writes no audit row', async (t) => {
  const h = await harness(t);
  const noCookie = await h.send('GET', '/v1/auth/oauth/github/callback?state=x&code=c');
  assert.equal(noCookie.headers.location, '/login?error=denied');

  const { cookie, state } = await startFlow(h);
  const wrong = await h.send('GET', `/v1/auth/oauth/github/callback?state=wrong&code=c`, { headers: { cookie: `${FLOW_COOKIE}=${cookie}` } });
  assert.equal(wrong.headers.location, '/login?error=denied');
  // The wrong-state attempt consumed the flow: a replay with the right state fails.
  const replay = await h.send('GET', `/v1/auth/oauth/github/callback?state=${state}&code=c`, { headers: { cookie: `${FLOW_COOKIE}=${cookie}` } });
  assert.equal(replay.headers.location, '/login?error=denied');
  assert.deepEqual(h.calls.audit, []);
  assert.equal(h.calls.login.length, 0);
});

test('callback with ?error= is denied and clears the flow cookie', async (t) => {
  const h = await harness(t);
  const { cookie, state } = await startFlow(h);
  const res = await h.send('GET', `/v1/auth/oauth/github/callback?state=${state}&error=access_denied`, { headers: { cookie: `${FLOW_COOKIE}=${cookie}` } });
  assert.equal(res.headers.location, '/login?error=denied');
  assert.match([].concat(res.headers['set-cookie']).join('\n'), /__Host-sigil_oauth=; Max-Age=0/);
  assert.equal(h.flowStore.take(cookie), null);
});

test('callback maps a provider PROVIDER_ERROR to provider_error', async (t) => {
  const h = await harness(t, { providerOverrides: { exchangeCode: async () => { throw Object.assign(new Error('boom'), { code: 'PROVIDER_ERROR' }); } } });
  const { cookie, state } = await startFlow(h);
  const res = await h.send('GET', `/v1/auth/oauth/github/callback?state=${state}&code=c`, { headers: { cookie: `${FLOW_COOKIE}=${cookie}` } });
  assert.equal(res.headers.location, '/login?error=provider_error');
});

test('callback success sets the session cookie, clears the flow cookie, and revokes the presented session', async (t) => {
  const h = await harness(t);
  const { cookie, state } = await startFlow(h);
  const res = await h.send('GET', `/v1/auth/oauth/github/callback?state=${state}&code=c`, {
    headers: { cookie: `${FLOW_COOKIE}=${cookie}; ${SESSION_COOKIE}=oldsession` },
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/');
  const set = [].concat(res.headers['set-cookie']);
  assert.ok(set.some((c) => c.startsWith('__Host-sigil_oauth=;') && /Max-Age=0/.test(c)));
  const session = set.find((c) => c.startsWith('__Host-sigil_session=') && !/Max-Age=0/.test(c));
  assert.ok(session);
  assert.match(session, /Max-Age=604800/);
  const revoke = h.calls.pool.find((c) => /UPDATE human_sessions SET revoked_at/.test(c.sql));
  assert.equal(revoke.params[0], hashCookie('oldsession'));
  assert.ok(h.calls.reserve.some((r) => r.kind === 'oauth_provider_subject' && r.id === 'https://github.com|1'));
  assert.equal(h.calls.login[0].inviteToken, null);
  assert.equal(h.calls.login[0].sessionId, hashCookie(session.split(';')[0].slice('__Host-sigil_session='.length)));
});

test('callback maps non-login outcomes onto the login error codes', async (t) => {
  for (const outcome of ['denied', 'invite_required', 'invite_expired', 'join_request_limit']) {
    const h = await harness(t, { completeLoginImpl: async () => ({ outcome }) });
    const { cookie, state } = await startFlow(h);
    const res = await h.send('GET', `/v1/auth/oauth/github/callback?state=${state}&code=c`, { headers: { cookie: `${FLOW_COOKIE}=${cookie}` } });
    assert.equal(res.headers.location, `/login?error=${outcome}`);
    assert.equal(cookieOf(res, SESSION_COOKIE), null);
  }
});

test('me returns the principal shape with is_operator, and logout revokes everything', async (t) => {
  const principal = { human_id: 'usr_x', endpoint_id: 'ep_x', session_id: 'sess_hash', display_name: 'Xavier' };
  const h = await harness(t, { principal });
  const headers = { cookie: `${SESSION_COOKIE}=whatever`, origin: O, 'x-sigil-csrf': '1' };
  const me = await h.send('GET', '/v1/auth/me', { headers });
  assert.deepEqual(JSON.parse(me.body), { human_id: 'usr_x', endpoint_id: 'ep_x', display_name: 'Xavier', is_operator: false });

  const op = await harness(t, { principal: { ...principal, human_id: OPERATOR } });
  assert.equal(JSON.parse((await op.send('GET', '/v1/auth/me', { headers })).body).is_operator, true);

  const out = await h.send('POST', '/v1/auth/logout', { headers });
  assert.equal(out.status, 204);
  assert.match(out.headers['set-cookie'].join(), /^__Host-sigil_session=; Max-Age=0; /);
  assert.match(out.headers['set-cookie'].join(), /Secure.*Path=\/.*HttpOnly.*SameSite=Lax/);
  assert.deepEqual(h.calls.closeSession, ['sess_hash']);
  assert.deepEqual(h.calls.revokeSession, ['sess_hash']);
  assert.equal(h.calls.audit[0].eventType, 'human_session.revoked');
  assert.ok(h.calls.pool.some((c) => /UPDATE human_sessions SET revoked_at/.test(c.sql) && c.params[0] === 'sess_hash'));
});

test('global start ceiling returns 429 for a normal flow but a --self flow still starts', async (t) => {
  const { hashInviteToken } = await import('./invites.mjs');
  const invites = {
    [hashInviteToken('selftok')]: { invite_id: 'inv_self', target_human_id: OPERATOR },
    [hashInviteToken('guesttok')]: { invite_id: 'inv_guest', target_human_id: null },
  };
  const h = await harness(t, { limits: { oauth_start: true }, invites });
  const normal = await h.send('POST', '/v1/auth/oauth/github/start', { headers: startHeaders, body: '{}' });
  assert.equal(normal.status, 429);
  const guest = await h.send('POST', '/v1/auth/oauth/github/start', { headers: startHeaders, body: startBody('guesttok') });
  assert.equal(guest.status, 429);
  const self = await h.send('POST', '/v1/auth/oauth/github/start', { headers: startHeaders, body: startBody('selftok') });
  assert.equal(self.status, 302);
  const global = h.calls.reserve.find((r) => r.kind === 'oauth_start');
  assert.equal(global.id, 'global');
  assert.equal(global.limit, 60);
  assert.equal(global.windowStart, '2030-01-02T03:04:00.000Z');
});

test('flow store cap yields 503', async (t) => {
  const h = await harness(t);
  h.flowStore.start = () => { throw Object.assign(new Error('full'), { code: 'FLOW_CAP' }); };
  assert.equal((await h.send('POST', '/v1/auth/oauth/github/start', { headers: startHeaders, body: '{}' })).status, 503);
});

test('callback sends join_requests to each room a login queued a request for (#272)', async (t) => {
  const frames = [];
  const h = await harness(t, {
    completeLoginImpl: async () => ({ outcome: 'login', human_id: 'usr_g', endpoint_id: 'ep_g', join_requests: [{ request_id: 'jreq_1', room_id: 'room_a' }] }),
    repoOverrides: { listRoomMembers: async () => [{ endpoint_id: 'ep_owner', response_mode: null }], lookupRecipientEndpoint: async () => ({ kind: 'human' }) },
    streamOverrides: { notifyRoom: (endpointId, frame) => frames.push([endpointId, frame]) },
  });
  const { cookie, state } = await startFlow(h);
  const res = await h.send('GET', `/v1/auth/oauth/github/callback?state=${state}&code=c`, { headers: { cookie: `${FLOW_COOKIE}=${cookie}` } });
  assert.equal(res.headers.location, '/');
  assert.deepEqual(frames, [['ep_owner', { room_id: 'room_a', changed: 'join_requests' }]]);
});

test('a return_to to the connector consent page brings the browser back there after sign-in', async (t) => {
  const h = await harness(t);
  const returnTo = '/v1/connector-oauth/authorize?client_id=coc_1&state=s%201';
  const started = await h.send('POST', '/v1/auth/oauth/github/start', {
    headers: { origin: O, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ return_to: returnTo }).toString(),
  });
  const cookie = cookieOf(started, FLOW_COOKIE);
  const state = new URL(started.headers.location).searchParams.get('state');
  const res = await h.send('GET', `/v1/auth/oauth/github/callback?state=${state}&code=c`, { headers: { cookie: `${FLOW_COOKIE}=${cookie}` } });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, returnTo);
});

test('return_to anywhere other than the connector consent page is ignored', async (t) => {
  for (const returnTo of ['https://evil.test/x', '//evil.test/v1/connector-oauth/authorize?x=1', '/rooms', '/v1/connector-oauth/authorize/../../x?y=1', '/v1/connector-oauth/authorize?a=\\evil']) {
    const h = await harness(t);
    const started = await h.send('POST', '/v1/auth/oauth/github/start', { headers: startHeaders, body: JSON.stringify({ return_to: returnTo }) });
    const cookie = cookieOf(started, FLOW_COOKIE);
    const state = new URL(started.headers.location).searchParams.get('state');
    const res = await h.send('GET', `/v1/auth/oauth/github/callback?state=${state}&code=c`, { headers: { cookie: `${FLOW_COOKIE}=${cookie}` } });
    assert.equal(res.headers.location, '/', `return_to ${returnTo} must not be followed`);
  }
});

test('GET /v1/auth/providers lists the configured providers by name and label, with no credential', async (t) => {
  const h = await harness(t, { providerOverrides: { label: 'GitHub' } });
  const res = await h.send('GET', '/v1/auth/providers');
  assert.equal(res.status, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(res.body), { providers: [{ name: 'github', label: 'GitHub' }], passkeys: true });
  assert.equal((await h.send('POST', '/v1/auth/providers', { headers: startHeaders, body: '{}' })).status, 404);
});

test('callback hands every token the provider returned, and the flow nonce, to resolveIdentity (ID-token providers)', async (t) => {
  const seen = [];
  const sent = {};
  const h = await harness(t, {
    providerOverrides: {
      authorizeUrl({ state, nonce, codeChallenge }) { sent.nonce = nonce; return `https://idp.test/authorize?state=${state}&nonce=${nonce}&code_challenge=${codeChallenge}`; },
      exchangeCode: async () => ({ idToken: 'id.tok.en' }),
      resolveIdentity: async (args) => { seen.push(args); return { issuer: 'https://accounts.google.com', subject: 'g-1', email: 'a@example.com', emailVerified: true }; },
    },
  });
  const { cookie, state } = await startFlow(h);
  const res = await h.send('GET', `/v1/auth/oauth/github/callback?state=${state}&code=c`, { headers: { cookie: `${FLOW_COOKIE}=${cookie}` } });
  assert.equal(res.status, 302);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].idToken, 'id.tok.en');
  assert.ok(sent.nonce && sent.nonce.length >= 32);
  assert.equal(seen[0].expectedNonce, sent.nonce);
  assert.equal(h.calls.login[0].provider, 'github');
  assert.equal(h.calls.login[0].authenticationMethod, 'oauth_github');
  assert.ok(h.calls.reserve.some((r) => r.kind === 'oauth_provider_subject' && r.id === 'https://accounts.google.com|g-1'));
});


// --- Connected accounts (#434 step 4) ------------------------------------

const PRINCIPAL = { human_id: 'usr_ada', endpoint_id: 'ep_ada', session_id: 'sess_ada', display_name: 'Ada' };
const GH = 'https://github.com';

function accountsRepo({ issuedAt = NOW, identities = [], txClient = null, sessionIssuer = GH, sessionSubject = '1' } = {}) {
  const queries = [];
  return {
    queries,
    repoOverrides: {
      pool: {
        query: async (sql, params) => {
          queries.push({ sql, params });
          if (/FROM human_sessions WHERE session_id/.test(sql)) {
            return { rows: params[0] === PRINCIPAL.session_id ? [{ human_id: PRINCIPAL.human_id, endpoint_id: PRINCIPAL.endpoint_id, issued_at: issuedAt, identity_issuer: sessionIssuer, identity_subject: sessionSubject }] : [] };
          }
          if (/FROM oidc_identities i\s+LEFT JOIN sign_in_passkeys/.test(sql)) return { rows: identities };
          return { rows: [] };
        },
      },
      withTransaction: async (fn) => fn(txClient ?? { query: async () => ({ rows: [] }) }),
      createOidcIdentity: async (args) => { queries.push({ create: args }); return args; },
    },
  };
}

const linkStart = (h, provider = 'github') => h.send('POST', `/v1/auth/oauth/${provider}/start`, { headers: { origin: O, 'content-type': 'application/x-www-form-urlencoded', cookie: `${SESSION_COOKIE}=s` }, body: 'intent=link' });

test('adding a sign-in with no session goes back to Settings without starting a flow', async (t) => {
  const repo = accountsRepo();
  const h = await harness(t, { repoOverrides: repo.repoOverrides });
  const res = await linkStart(h);
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/settings?accounts=signed_out');
  assert.equal(h.calls.authorizeUrl, 0);
});

test('adding a sign-in needs a session issued in the last 5 minutes', async (t) => {
  const repo = accountsRepo({ issuedAt: new Date(NOW.getTime() - 6 * 60_000) });
  const h = await harness(t, { principal: PRINCIPAL, repoOverrides: repo.repoOverrides });
  const res = await linkStart(h);
  assert.equal(res.headers.location, '/settings?accounts=reauth_required');
  assert.equal(h.calls.authorizeUrl, 0);
});

test('a fresh session starts a link flow bound to that session', async (t) => {
  const repo = accountsRepo({ issuedAt: new Date(NOW.getTime() - 60_000) });
  const h = await harness(t, { principal: PRINCIPAL, repoOverrides: repo.repoOverrides });
  const res = await linkStart(h);
  assert.equal(res.status, 302);
  assert.equal(h.calls.authorizeUrl, 1);
  const flow = h.flowStore.take(cookieOf(res, FLOW_COOKIE));
  assert.deepEqual(flow.link, { humanId: 'usr_ada', endpointId: 'ep_ada', sessionId: 'sess_ada' });
});

test('a link callback attaches the identity to the session human, logs no one in, and returns to Settings', async (t) => {
  const tx = { calls: [], query: async (sql) => {
    tx.calls.push(sql);
    if (/FROM humans WHERE human_id/.test(sql)) return { rows: [{ status: 'active' }] };
    if (/FROM endpoints WHERE endpoint_id/.test(sql)) return { rows: [{ status: 'active', kind: 'human', owner_id: 'usr_ada' }] };
    return { rows: [] };
  } };
  const repo = accountsRepo({ issuedAt: new Date(NOW.getTime() - 60_000), txClient: tx });
  const h = await harness(t, { principal: PRINCIPAL, repoOverrides: repo.repoOverrides, providerOverrides: { resolveIdentity: async () => ({ issuer: 'https://accounts.google.com', subject: 'g-1', email: 'ada@example.com', emailVerified: true }) } });
  const start = await linkStart(h);
  const cookie = cookieOf(start, FLOW_COOKIE);
  const state = new URL(start.headers.location).searchParams.get('state');
  const res = await h.send('GET', `/v1/auth/oauth/github/callback?state=${state}&code=c`, { headers: { cookie: `${FLOW_COOKIE}=${cookie}; ${SESSION_COOKIE}=s` } });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/settings?accounts=linked');
  const set = [].concat(res.headers['set-cookie'] ?? []);
  assert.ok(!set.some((c) => c.startsWith('__Host-sigil_session=') && !/Max-Age=0/.test(c)), 'no new session cookie');
  assert.equal(h.calls.login.length, 0, 'completeLogin is not called');
  const created = repo.queries.find((q) => q.create);
  assert.deepEqual({ issuer: created.create.issuer, subject: created.create.subject, humanId: created.create.humanId, endpointId: created.create.endpointId, verifiedVia: created.create.verifiedVia },
    { issuer: 'https://accounts.google.com', subject: 'g-1', humanId: 'usr_ada', endpointId: 'ep_ada', verifiedVia: 'oauth' });
  assert.ok(tx.calls.some((sql) => /oidc_identity\.linked|INSERT INTO audit_events/.test(sql)));
});

test('a link callback in a browser without the starting session links nothing', async (t) => {
  const repo = accountsRepo({ issuedAt: new Date(NOW.getTime() - 60_000) });
  const h = await harness(t, { principal: PRINCIPAL, repoOverrides: repo.repoOverrides });
  const start = await linkStart(h);
  const cookie = cookieOf(start, FLOW_COOKIE);
  const state = new URL(start.headers.location).searchParams.get('state');
  // No session cookie on the callback.
  const res = await h.send('GET', `/v1/auth/oauth/github/callback?state=${state}&code=c`, { headers: { cookie: `${FLOW_COOKIE}=${cookie}` } });
  assert.equal(res.headers.location, '/settings?accounts=signed_out');
  assert.ok(!repo.queries.some((q) => q.create));
});

test('a cancelled link flow returns to Settings, not the login page', async (t) => {
  const repo = accountsRepo({ issuedAt: new Date(NOW.getTime() - 60_000) });
  const h = await harness(t, { principal: PRINCIPAL, repoOverrides: repo.repoOverrides });
  const start = await linkStart(h);
  const cookie = cookieOf(start, FLOW_COOKIE);
  const state = new URL(start.headers.location).searchParams.get('state');
  const res = await h.send('GET', `/v1/auth/oauth/github/callback?state=${state}&error=access_denied`, { headers: { cookie: `${FLOW_COOKIE}=${cookie}; ${SESSION_COOKIE}=s` } });
  assert.equal(res.headers.location, '/settings?accounts=cancelled');
});

test('GET /v1/auth/identities lists the person\'s sign-ins, marks the current one, and says how long changes are open', async (t) => {
  const repo = accountsRepo({
    issuedAt: new Date(NOW.getTime() - 60_000),
    identities: [{ issuer: GH, subject: '1', created_at: new Date('2029-01-01T00:00:00Z') }, { issuer: 'https://accounts.google.com', subject: 'g-1', created_at: new Date('2029-02-01T00:00:00Z') }],
  });
  const h = await harness(t, { principal: PRINCIPAL, repoOverrides: repo.repoOverrides, providerOverrides: { label: 'GitHub', issuer: GH } });
  const res = await h.send('GET', '/v1/auth/identities');
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.deepEqual(body.identities.map((i) => [i.provider, i.label, i.current]), [['github', 'GitHub', true], [null, 'https://accounts.google.com', false]]);
  assert.deepEqual(body.providers, [{ name: 'github', label: 'GitHub' }]);
  assert.equal(body.reauth_until, new Date(NOW.getTime() - 60_000 + 5 * 60_000).toISOString());
});

test('POST /v1/auth/identities/remove needs a fresh sign-in, and refuses the sign-in in use', async (t) => {
  const csrf = { origin: O, 'x-sigil-csrf': '1', 'content-type': 'application/json' };
  const stale = accountsRepo({ issuedAt: new Date(NOW.getTime() - 10 * 60_000) });
  const h1 = await harness(t, { principal: PRINCIPAL, repoOverrides: stale.repoOverrides });
  const r1 = await h1.send('POST', '/v1/auth/identities/remove', { headers: csrf, body: JSON.stringify({ issuer: GH, subject: '2' }) });
  assert.equal(r1.status, 403);
  assert.equal(JSON.parse(r1.body).code, 'REAUTH_REQUIRED');

  const fresh = accountsRepo({ issuedAt: new Date(NOW.getTime() - 60_000) });
  const h2 = await harness(t, { principal: PRINCIPAL, repoOverrides: fresh.repoOverrides });
  const r2 = await h2.send('POST', '/v1/auth/identities/remove', { headers: csrf, body: JSON.stringify({ issuer: GH, subject: '1' }) });
  assert.equal(r2.status, 409);
  assert.equal(JSON.parse(r2.body).code, 'CURRENT_SIGN_IN');
  const r3 = await h2.send('POST', '/v1/auth/identities/remove', { headers: csrf, body: '{}' });
  assert.equal(r3.status, 400);
  // Without the CSRF header the listener refuses before the handler runs.
  const r4 = await h2.send('POST', '/v1/auth/identities/remove', { headers: { origin: O, 'content-type': 'application/json' }, body: JSON.stringify({ issuer: GH, subject: '2' }) });
  assert.equal(r4.status, 403);
});

test('start accepts return_to=/settings for the fresh sign-in Connected accounts asks for, and nothing else new', async (t) => {
  const h = await harness(t);
  const ok = await h.send('POST', '/v1/auth/oauth/github/start', { headers: { origin: O, 'content-type': 'application/x-www-form-urlencoded' }, body: 'return_to=%2Fsettings' });
  assert.equal(h.flowStore.take(cookieOf(ok, FLOW_COOKIE)).returnTo, '/settings');
  for (const bad of ['/settings/x', '//evil.example/settings', 'https://evil.example/settings', '/rooms']) {
    const res = await h.send('POST', '/v1/auth/oauth/github/start', { headers: { origin: O, 'content-type': 'application/x-www-form-urlencoded' }, body: `return_to=${encodeURIComponent(bad)}` });
    assert.equal(h.flowStore.take(cookieOf(res, FLOW_COOKIE)).returnTo, null, bad);
  }
});

// --- Passkeys (#434 step 5) ----------------------------------------------

const RP = new URL(O).hostname;

// A fake database holding one passkey row, enough for the passkey routes.
function passkeyRepo({ issuedAt = NOW, stored = null, identityStatus = 'active', humanStatus = 'active', counterWins = true, existingIds = [] } = {}) {
  const writes = [];
  const sessions = [];
  const txClient = {
    query: async (sql, params) => {
      if (/FROM oidc_identities WHERE issuer = \$1 AND subject = \$2 AND verified_via = 'passkey' FOR UPDATE/.test(sql)) {
        return { rows: stored && params[1] === stored.credential_id ? [{ human_id: stored.human_id, endpoint_id: stored.endpoint_id, status: identityStatus }] : [] };
      }
      if (/FROM humans WHERE human_id/.test(sql)) return { rows: [{ status: humanStatus }] };
      if (/FROM endpoints WHERE endpoint_id/.test(sql)) return { rows: [{ status: 'active', kind: 'human', owner_id: params[0] === 'ep_ada' ? 'usr_ada' : null }] };
      if (/^\s*UPDATE sign_in_passkeys/.test(sql)) { writes.push({ sql, params }); return { rowCount: counterWins ? 1 : 0, rows: [] }; }
      if (/count\(\*\)::int AS n FROM sign_in_passkeys/.test(sql)) return { rows: [{ n: existingIds.length }] };
      if (/SELECT 1 FROM oidc_identities/.test(sql)) return { rows: [] };
      if (/^\s*INSERT/.test(sql)) { writes.push({ sql, params }); return { rows: [] }; }
      return { rows: [] };
    },
  };
  return {
    writes,
    sessions,
    repoOverrides: {
      pool: {
        query: async (sql, params) => {
          if (/FROM human_sessions WHERE session_id/.test(sql)) {
            return { rows: [{ human_id: PRINCIPAL.human_id, endpoint_id: PRINCIPAL.endpoint_id, issued_at: issuedAt, identity_issuer: GH, identity_subject: '1' }] };
          }
          if (/SELECT \* FROM sign_in_passkeys WHERE credential_id/.test(sql)) return { rows: stored && params[0] === stored.credential_id ? [stored] : [] };
          if (/SELECT credential_id FROM sign_in_passkeys WHERE human_id/.test(sql)) return { rows: existingIds.map((credential_id) => ({ credential_id })) };
          return { rows: [] };
        },
      },
      withTransaction: async (fn) => fn(txClient),
      createHumanSession: async (args) => { sessions.push(args); return args; },
    },
  };
}

async function registeredPasskey() {
  const { createSoftAuthenticator } = await import('../../../integration/fixtures/soft-authenticator.mjs');
  const { verifyRegistration } = await import('./passkeys.mjs');
  const auth = createSoftAuthenticator({ rpId: RP, origin: O });
  const reg = verifyRegistration({ credential: auth.create({ challenge: 'x' }), challenge: 'x', origin: O, rpId: RP });
  return { auth, stored: { credential_id: reg.credentialId, human_id: 'usr_ada', endpoint_id: 'ep_ada', public_key: reg.spki, algorithm: reg.algorithm, sign_count: '0' } };
}

const json = (headers = {}) => ({ origin: O, 'content-type': 'application/json', ...headers });

test('passkey options need this site\'s Origin, and hand out a one-time challenge tied to a cookie', async (t) => {
  const h = await harness(t);
  assert.equal((await h.send('POST', '/v1/auth/passkey/options', { headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' })).status, 403);
  const res = await h.send('POST', '/v1/auth/passkey/options', { headers: json(), body: '{}' });
  assert.equal(res.status, 200);
  const { publicKey } = JSON.parse(res.body);
  assert.equal(publicKey.rpId, RP);
  assert.equal(publicKey.userVerification, 'required');
  assert.deepEqual(publicKey.allowCredentials, []);
  assert.match(publicKey.challenge, /^[A-Za-z0-9_-]{20,}$/);
  assert.ok(cookieOf(res, '__Host-sigil_passkey'));
});

test('signing in with a passkey opens a session; the challenge works once', async (t) => {
  const { auth, stored } = await registeredPasskey();
  const repo = passkeyRepo({ stored });
  const h = await harness(t, { repoOverrides: repo.repoOverrides });
  const opts = await h.send('POST', '/v1/auth/passkey/options', { headers: json(), body: '{}' });
  const cookie = `__Host-sigil_passkey=${cookieOf(opts, '__Host-sigil_passkey')}`;
  const assertion = auth.get({ challenge: JSON.parse(opts.body).publicKey.challenge });
  const res = await h.send('POST', '/v1/auth/passkey/verify', { headers: json({ cookie }), body: JSON.stringify(assertion) });
  assert.equal(res.status, 200, res.body);
  assert.ok(cookieOf(res, SESSION_COOKIE));
  assert.equal(repo.sessions.length, 1);
  assert.equal(repo.sessions[0].humanId, 'usr_ada');
  assert.equal(repo.sessions[0].authenticationMethod, 'passkey');
  assert.equal(repo.sessions[0].identityIssuer, 'sigil:passkey');
  assert.equal(repo.sessions[0].identitySubject, stored.credential_id);
  assert.deepEqual(repo.writes.find((w) => /UPDATE sign_in_passkeys/.test(w.sql)).params.slice(0, 2), [stored.credential_id, 1]);
  const replay = await h.send('POST', '/v1/auth/passkey/verify', { headers: json({ cookie }), body: JSON.stringify(assertion) });
  assert.equal(replay.status, 400);
  assert.equal(JSON.parse(replay.body).code, 'PASSKEY_EXPIRED');
});

test('a passkey sign-in is refused alike for a bad signature, an unknown passkey, a suspended identity or a lost counter race', async (t) => {
  const { auth, stored } = await registeredPasskey();
  const cases = [
    [{ stored }, (ch) => auth.get({ challenge: ch, tamper: true })],
    [{ stored: null }, (ch) => auth.get({ challenge: ch })],
    [{ stored, identityStatus: 'suspended' }, (ch) => auth.get({ challenge: ch })],
    [{ stored, humanStatus: 'suspended' }, (ch) => auth.get({ challenge: ch })],
    [{ stored, counterWins: false }, (ch) => auth.get({ challenge: ch })],
  ];
  for (const [opts, make] of cases) {
    const repo = passkeyRepo(opts);
    const h = await harness(t, { repoOverrides: repo.repoOverrides });
    const o = await h.send('POST', '/v1/auth/passkey/options', { headers: json(), body: '{}' });
    const res = await h.send('POST', '/v1/auth/passkey/verify', { headers: json({ cookie: `__Host-sigil_passkey=${cookieOf(o, '__Host-sigil_passkey')}` }), body: JSON.stringify(make(JSON.parse(o.body).publicKey.challenge)) });
    assert.equal(res.status, 401, JSON.stringify(Object.keys(opts)));
    assert.equal(JSON.parse(res.body).code, 'PASSKEY_DENIED');
    assert.equal(cookieOf(res, SESSION_COOKIE), null);
    assert.equal(repo.sessions.length, 0);
  }
});

test('passkey verify with no challenge cookie is PASSKEY_EXPIRED', async (t) => {
  const h = await harness(t);
  const res = await h.send('POST', '/v1/auth/passkey/verify', { headers: json(), body: '{}' });
  assert.equal(res.status, 400);
  assert.equal(JSON.parse(res.body).code, 'PASSKEY_EXPIRED');
});

test('adding a passkey needs a fresh sign-in, then stores it as a sign-in method of the signed-in person', async (t) => {
  const csrf = json({ 'x-sigil-csrf': '1' });
  const stale = passkeyRepo({ issuedAt: new Date(NOW.getTime() - 10 * 60_000) });
  const h1 = await harness(t, { principal: PRINCIPAL, repoOverrides: stale.repoOverrides });
  const r1 = await h1.send('POST', '/v1/auth/passkeys/register/options', { headers: csrf, body: '{}' });
  assert.equal(r1.status, 403);
  assert.equal(JSON.parse(r1.body).code, 'REAUTH_REQUIRED');
  // Without the CSRF header the listener refuses before the handler runs.
  assert.equal((await h1.send('POST', '/v1/auth/passkeys/register/options', { headers: json(), body: '{}' })).status, 403);

  const fresh = passkeyRepo({ issuedAt: new Date(NOW.getTime() - 60_000), existingIds: ['old-key'] });
  const h2 = await harness(t, { principal: PRINCIPAL, repoOverrides: fresh.repoOverrides });
  const opts = await h2.send('POST', '/v1/auth/passkeys/register/options', { headers: csrf, body: '{}' });
  assert.equal(opts.status, 200);
  const { publicKey } = JSON.parse(opts.body);
  assert.equal(publicKey.rp.id, RP);
  assert.equal(publicKey.attestation, 'none');
  assert.equal(publicKey.authenticatorSelection.userVerification, 'required');
  assert.deepEqual(publicKey.excludeCredentials, [{ type: 'public-key', id: 'old-key' }]);
  assert.deepEqual(publicKey.pubKeyCredParams.map((p) => p.alg), [-7, -8, -257]);

  const { createSoftAuthenticator } = await import('../../../integration/fixtures/soft-authenticator.mjs');
  const auth = createSoftAuthenticator({ rpId: RP, origin: O, userHandle: publicKey.user.id });
  const res = await h2.send('POST', '/v1/auth/passkeys/register', { headers: csrf, body: JSON.stringify({ credential: auth.create({ challenge: publicKey.challenge }), label: '  Laptop  ' }) });
  assert.equal(res.status, 200, res.body);
  const insertIdentity = fresh.writes.find((w) => /INSERT INTO oidc_identities/.test(w.sql));
  assert.deepEqual([insertIdentity.params[0], insertIdentity.params[1], insertIdentity.params[2]], ['sigil:passkey', auth.id, 'usr_ada']);
  const insertKey = fresh.writes.find((w) => /INSERT INTO sign_in_passkeys/.test(w.sql));
  assert.equal(insertKey.params[6], 'Laptop');
  // The challenge is gone after one use.
  const again = await h2.send('POST', '/v1/auth/passkeys/register', { headers: csrf, body: JSON.stringify({ credential: auth.create({ challenge: publicKey.challenge }) }) });
  assert.equal(again.status, 400);
  assert.equal(JSON.parse(again.body).code, 'PASSKEY_EXPIRED');
});

test('adding a passkey refuses an answer for another site or without user verification', async (t) => {
  const csrf = json({ 'x-sigil-csrf': '1' });
  const { createSoftAuthenticator } = await import('../../../integration/fixtures/soft-authenticator.mjs');
  for (const auth of [createSoftAuthenticator({ rpId: 'evil.example', origin: O }), createSoftAuthenticator({ rpId: RP, origin: O, userVerified: false })]) {
    const repo = passkeyRepo({ issuedAt: new Date(NOW.getTime() - 60_000) });
    const h = await harness(t, { principal: PRINCIPAL, repoOverrides: repo.repoOverrides });
    const { publicKey } = JSON.parse((await h.send('POST', '/v1/auth/passkeys/register/options', { headers: csrf, body: '{}' })).body);
    const res = await h.send('POST', '/v1/auth/passkeys/register', { headers: csrf, body: JSON.stringify({ credential: auth.create({ challenge: publicKey.challenge }) }) });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).code, 'PASSKEY_INVALID');
    assert.equal(repo.writes.length, 0);
  }
});
