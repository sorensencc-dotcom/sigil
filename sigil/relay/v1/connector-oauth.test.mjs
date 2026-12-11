import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import {
  createConnectorOAuthBearerRoutes, createConnectorAuthorizeRoute, safeReturnTo, validRedirectUri, pkceChallenge, sha256Hex,
  ACCESS_TTL_MS, MAX_CLIENTS_PER_ENDPOINT, escapeHtml,
} from './connector-oauth.mjs';
import { createPublicListener } from './oauth/public-listener.mjs';

const O = 'https://rooms.test';
const OPERATOR = 'usr_operator';
const AGENT = { endpoint_id: 'ep_claude', owner_id: OPERATOR };
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

// In-memory stand-in with the same outcomes as connector-oauth-store.mjs.
function memoryStore() {
  const clients = new Map(); const grants = new Map(); const codes = new Map(); const tokens = new Map();
  const endpoints = new Map([['ep_claude', { endpoint_id: 'ep_claude', display_name: 'Claude', kind: 'agent', status: 'active' }], ['ep_other', { endpoint_id: 'ep_other', display_name: 'Other', kind: 'agent', status: 'active' }]]);
  const revoke = (grantId, reason) => { const g = grants.get(grantId); if (g && !g.revoked_at) Object.assign(g, { revoked_at: new Date(), revoked_reason: reason }); };
  const insertTokens = (grantId, t, now) => {
    tokens.set(t.accessHash, { grant_id: grantId, kind: 'access', expires_at: t.accessExpiresAt, created_at: now });
    tokens.set(t.refreshHash, { grant_id: grantId, kind: 'refresh', expires_at: t.refreshExpiresAt, created_at: now });
  };
  return {
    clients, grants, codes, tokens, endpoints,
    async getAgentEndpoint(id) { return endpoints.get(id) ?? null; },
    async countClients(id) { return [...clients.values()].filter((c) => c.endpoint_id === id).length; },
    async insertClient({ clientId, endpointId, clientName, redirectUris }) { clients.set(clientId, { client_id: clientId, endpoint_id: endpointId, client_name: clientName, redirect_uris: redirectUris }); },
    async getClient(id) { return clients.get(id) ?? null; },
    async createGrantWithCode({ grantId, clientId, endpointId, humanId, scope, resource, codeHash, redirectUri, codeChallenge, expiresAt }) {
      grants.set(grantId, { grant_id: grantId, client_id: clientId, endpoint_id: endpointId, human_id: humanId, scope, resource, revoked_at: null });
      codes.set(codeHash, { grant_id: grantId, redirect_uri: redirectUri, code_challenge: codeChallenge, expires_at: expiresAt, consumed_at: null });
    },
    async redeemCode({ codeHash, clientId, endpointId, tokens: t, now }) {
      const code = codes.get(codeHash); const grant = code && grants.get(code.grant_id);
      if (!code || grant.client_id !== clientId || grant.endpoint_id !== endpointId || grant.revoked_at) return { outcome: 'invalid' };
      if (code.consumed_at) { revoke(code.grant_id, 'code_reused'); return { outcome: 'reused' }; }
      if (code.expires_at <= now) return { outcome: 'invalid' };
      if (!t.check({ ...grant, ...code })) return { outcome: 'invalid' };
      code.consumed_at = now; insertTokens(code.grant_id, t, now);
      return { outcome: 'ok', grant };
    },
    async rotateRefresh({ refreshHash, clientId, endpointId, tokens: t, now }) {
      const token = tokens.get(refreshHash); const grant = token && grants.get(token.grant_id);
      if (!token || token.kind !== 'refresh' || grant.client_id !== clientId || grant.endpoint_id !== endpointId || grant.revoked_at) return { outcome: 'invalid' };
      if (token.rotated_at) { revoke(token.grant_id, 'refresh_reused'); return { outcome: 'reused' }; }
      if (token.expires_at <= now) return { outcome: 'invalid' };
      token.rotated_at = now; insertTokens(token.grant_id, t, now);
      return { outcome: 'ok', grant };
    },
    async lookupAccessToken(hash, now) {
      const token = tokens.get(hash); const grant = token && grants.get(token.grant_id);
      if (!token || token.kind !== 'access' || grant.revoked_at || token.expires_at <= now) return null;
      return { ...grant, expires_at: token.expires_at };
    },
  };
}

const readBody = async (request, max = 1 << 20) => {
  let raw = '';
  for await (const chunk of request) { raw += chunk; if (raw.length > max) throw Object.assign(new Error('too large'), { code: 'REQUEST_TOO_LARGE' }); }
  return raw;
};

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return (method, path, { headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let data = ''; res.on('data', (c) => (data += c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data, json: () => JSON.parse(data) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function harness(t, { principal = AGENT, session = { human_id: OPERATOR, endpoint_id: 'ep_op' }, limits = {}, clock } = {}) {
  const store = memoryStore();
  const audit = [];
  const state = { now: clock ?? new Date('2030-01-02T03:04:05.000Z'), principal, session };
  const now = () => state.now;
  const repository = {
    reserveRateLimit: async (kind) => ({ allowed: !limits[kind] }),
    recordAuditEvent: async (event) => { audit.push(event); },
  };
  const bearer = createConnectorOAuthBearerRoutes({ store, repository, readBody, now, isAgent: async (p) => store.endpoints.get(p.endpoint_id)?.kind === 'agent' });
  const sendBearer = await listen(t, async (request, response) => {
    const parsedUrl = new URL(request.url, 'http://relay');
    if (!(await bearer({ request, response, parsedUrl, principal: state.principal }))) { response.writeHead(404); response.end(); }
  });
  const authorize = createConnectorAuthorizeRoute({
    store, publicOrigin: O, operatorHumanId: OPERATOR, readBody, now, repository,
    providers: { github: { authorizeUrl: () => 'https://github.test/login/oauth/authorize?x=1' } },
  });
  const listener = createPublicListener({
    publicOrigin: O,
    authenticateCookie: async () => state.session,
    handleOAuthPublicRoute: async () => false,
    handleOAuthSessionRoute: async () => false,
    handleRoomRoute: async () => false,
    handleContactsRoute: async () => false,
    handleConnectorAuthorizeRoute: authorize,
  });
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  const { port } = listener.address();
  const sendPublic = (method, path, { headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let data = ''; res.on('data', (c) => (data += c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
  return { store, audit, state, sendBearer, sendPublic };
}

const json = (body) => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const form = (fields) => ({ headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
const verifier = () => crypto.randomBytes(32).toString('base64url');

async function register(h, body = { client_name: 'Claude', redirect_uris: [CALLBACK] }) {
  const res = await h.sendBearer('POST', '/v1/connector-oauth/register', json(body));
  return { res, client: res.status === 201 ? res.json() : null };
}

function authorizeQuery(clientId, codeVerifier, extra = {}) {
  return new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: CALLBACK, code_challenge: pkceChallenge(codeVerifier), code_challenge_method: 'S256', state: 'st-1', scope: 'rooms', ...extra,
  });
}

async function approve(h, clientId, codeVerifier, extra = {}) {
  const fields = Object.fromEntries(authorizeQuery(clientId, codeVerifier, extra));
  const res = await h.sendPublic('POST', '/v1/connector-oauth/authorize', { headers: { origin: O, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...fields, decision: 'allow' }).toString() });
  return { res, location: res.headers.location ? new URL(res.headers.location) : null };
}

async function connect(h) {
  const { client } = await register(h);
  const v = verifier();
  const { location } = await approve(h, client.client_id, v);
  const res = await h.sendBearer('POST', '/v1/connector-oauth/token', form({ grant_type: 'authorization_code', code: location.searchParams.get('code'), redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: v }));
  return { client, tokens: res.json(), res };
}

test('redirect URIs must be https, or http only on loopback, with no fragment or credentials', () => {
  assert.ok(validRedirectUri(CALLBACK));
  assert.ok(validRedirectUri('http://127.0.0.1:3334/callback'));
  assert.ok(validRedirectUri('http://localhost/cb'));
  for (const bad of ['http://claude.ai/cb', 'https://claude.ai/cb#x', 'https://u:p@claude.ai/cb', 'javascript:alert(1)', '/relative', '', 42]) assert.equal(validRedirectUri(bad), false, String(bad));
});

test('register issues a public client bound to the calling connector', async (t) => {
  const h = await harness(t);
  const { res, client } = await register(h);
  assert.equal(res.status, 201);
  assert.match(client.client_id, /^coc_[0-9a-f]{32}$/);
  assert.equal(client.token_endpoint_auth_method, 'none');
  assert.deepEqual(client.redirect_uris, [CALLBACK]);
  assert.equal(h.store.clients.get(client.client_id).endpoint_id, 'ep_claude');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.ok(h.audit.some((e) => e.eventType === 'connector_oauth.client_registered'));
});

test('register refuses bad metadata, confidential clients, and callers that are not a connector agent', async (t) => {
  const h = await harness(t);
  assert.equal((await register(h, { redirect_uris: ['http://evil.test/cb'] })).res.json().error, 'invalid_redirect_uri');
  assert.equal((await register(h, { redirect_uris: [] })).res.json().error, 'invalid_redirect_uri');
  assert.equal((await register(h, { redirect_uris: [CALLBACK], token_endpoint_auth_method: 'client_secret_basic' })).res.json().error, 'invalid_client_metadata');
  assert.equal((await register(h, { redirect_uris: [CALLBACK], grant_types: ['client_credentials'] })).res.json().error, 'invalid_client_metadata');
  h.state.principal = { endpoint_id: 'ep_op', owner_id: OPERATOR, human_id: OPERATOR };
  assert.equal((await register(h)).res.status, 403);
  h.state.principal = { endpoint_id: 'ep_unknown', owner_id: OPERATOR };
  assert.equal((await register(h)).res.status, 403);
  h.state.principal = null;
  assert.equal((await register(h)).res.status, 403);
  assert.equal(h.store.clients.size, 0);
});

test('register is rate limited and capped per connector', async (t) => {
  const limited = await harness(t, { limits: { connector_oauth_register: true } });
  assert.equal((await register(limited)).res.status, 429);
  const h = await harness(t);
  for (let i = 0; i < MAX_CLIENTS_PER_ENDPOINT; i += 1) assert.equal((await register(h)).res.status, 201);
  const over = await register(h);
  assert.equal(over.res.status, 400);
  assert.match(over.res.json().error_description, /client limit/);
});

test('authorize with no session shows the sign-in page that returns here afterwards', async (t) => {
  const h = await harness(t, { session: null });
  const { client } = await register(h);
  const query = authorizeQuery(client.client_id, verifier());
  const res = await h.sendPublic('GET', `/v1/connector-oauth/authorize?${query}`);
  assert.equal(res.status, 200);
  assert.match(res.body, /Continue with GitHub/);
  assert.match(res.body, /action="\/v1\/auth\/oauth\/github\/start"/);
  const returnTo = /name="return_to" value="([^"]+)"/.exec(res.body)[1].replace(/&amp;/g, '&');
  assert.equal(safeReturnTo(returnTo, O), `/v1/connector-oauth/authorize?${query}`);
  assert.match(res.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(res.headers['content-security-policy'], /form-action 'self' https:\/\/github\.test/);
  assert.equal(res.headers['x-frame-options'], 'DENY');
});

test('authorize with the operator signed in shows a consent page naming the app, the agent and what it can do', async (t) => {
  const h = await harness(t);
  const { client } = await register(h);
  const res = await h.sendPublic('GET', `/v1/connector-oauth/authorize?${authorizeQuery(client.client_id, verifier())}`);
  assert.equal(res.status, 200);
  assert.match(res.body, /Allow Claude to use your Sigil rooms\?/);
  assert.match(res.body, /act as <strong>Claude<\/strong>/);
  assert.match(res.body, /post messages in those rooms/);
  assert.match(res.body, /name="decision" value="allow"/);
  assert.match(res.headers['content-security-policy'], /form-action 'self' https:\/\/claude\.ai/);
  assert.equal(h.store.grants.size, 0, 'showing the page grants nothing');
});

test('authorize refuses unknown clients and unregistered redirect URIs without redirecting', async (t) => {
  const h = await harness(t);
  const { client } = await register(h);
  const unknown = await h.sendPublic('GET', `/v1/connector-oauth/authorize?${authorizeQuery('coc_00000000000000000000000000000000', verifier())}`);
  assert.equal(unknown.status, 400);
  assert.equal(unknown.headers.location, undefined);
  const wrongRedirect = await h.sendPublic('GET', `/v1/connector-oauth/authorize?${authorizeQuery(client.client_id, verifier(), { redirect_uri: 'https://evil.test/cb' })}`);
  assert.equal(wrongRedirect.status, 400);
  assert.equal(wrongRedirect.headers.location, undefined);
});

test('authorize sends protocol errors back to the registered redirect URI with the state', async (t) => {
  const h = await harness(t);
  const { client } = await register(h);
  const plain = await h.sendPublic('GET', `/v1/connector-oauth/authorize?${authorizeQuery(client.client_id, verifier(), { code_challenge_method: 'plain' })}`);
  assert.equal(plain.status, 302);
  const location = new URL(plain.headers.location);
  assert.equal(location.origin + location.pathname, CALLBACK);
  assert.equal(location.searchParams.get('error'), 'invalid_request');
  assert.equal(location.searchParams.get('state'), 'st-1');
  const scope = await h.sendPublic('GET', `/v1/connector-oauth/authorize?${authorizeQuery(client.client_id, verifier(), { scope: 'rooms admin' })}`);
  assert.equal(new URL(scope.headers.location).searchParams.get('error'), 'invalid_scope');
});

test('only the relay operator can approve', async (t) => {
  const h = await harness(t, { session: { human_id: 'usr_guest', endpoint_id: 'ep_guest' } });
  const { client } = await register(h);
  const page = await h.sendPublic('GET', `/v1/connector-oauth/authorize?${authorizeQuery(client.client_id, verifier())}`);
  assert.equal(page.status, 403);
  const { res } = await approve(h, client.client_id, verifier());
  assert.equal(res.status, 403);
  assert.equal(h.store.grants.size, 0);
});

test('approval needs a same-origin form post and a live session', async (t) => {
  const h = await harness(t);
  const { client } = await register(h);
  const body = new URLSearchParams({ ...Object.fromEntries(authorizeQuery(client.client_id, verifier())), decision: 'allow' }).toString();
  const foreign = await h.sendPublic('POST', '/v1/connector-oauth/authorize', { headers: { origin: 'https://evil.test', 'content-type': 'application/x-www-form-urlencoded' }, body });
  assert.equal(foreign.status, 403);
  const crossSite = await h.sendPublic('POST', '/v1/connector-oauth/authorize', { headers: { origin: O, 'sec-fetch-site': 'cross-site', 'content-type': 'application/x-www-form-urlencoded' }, body });
  assert.equal(crossSite.status, 403);
  h.state.session = null;
  const signedOut = await h.sendPublic('POST', '/v1/connector-oauth/authorize', { headers: { origin: O, 'content-type': 'application/x-www-form-urlencoded' }, body });
  assert.equal(signedOut.status, 401);
  assert.equal(h.store.grants.size, 0);
});

test('cancel on the consent page returns access_denied and grants nothing', async (t) => {
  const h = await harness(t);
  const { client } = await register(h);
  const fields = Object.fromEntries(authorizeQuery(client.client_id, verifier()));
  const res = await h.sendPublic('POST', '/v1/connector-oauth/authorize', { headers: { origin: O, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...fields, decision: 'deny' }).toString() });
  assert.equal(new URL(res.headers.location).searchParams.get('error'), 'access_denied');
  assert.equal(h.store.grants.size, 0);
});

test('the full Connect flow: approve, exchange the code with PKCE, introspect, refresh', async (t) => {
  const h = await harness(t);
  const { client, tokens, res } = await connect(h);
  assert.equal(res.status, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(tokens.expires_in, ACCESS_TTL_MS / 1000);
  assert.equal(tokens.scope, 'rooms');
  const grant = [...h.store.grants.values()][0];
  assert.equal(grant.human_id, OPERATOR);
  assert.equal(grant.endpoint_id, 'ep_claude');
  assert.ok(h.audit.some((e) => e.eventType === 'connector_oauth.granted' && e.actorHumanId === OPERATOR));
  assert.ok(!h.store.tokens.has(tokens.access_token), 'tokens are stored only as hashes');
  assert.ok(h.store.tokens.has(sha256Hex(tokens.access_token)));

  const active = (await h.sendBearer('POST', '/v1/connector-oauth/introspect', form({ token: tokens.access_token }))).json();
  assert.equal(active.active, true);
  assert.equal(active.client_id, client.client_id);
  assert.equal(active.sub, OPERATOR);
  assert.equal(active.scope, 'rooms');

  const refreshed = await h.sendBearer('POST', '/v1/connector-oauth/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id }));
  assert.equal(refreshed.status, 200);
  assert.notEqual(refreshed.json().refresh_token, tokens.refresh_token, 'refresh tokens rotate');
});

test('a code works once; reusing it revokes the grant and its tokens', async (t) => {
  const h = await harness(t);
  const { client } = await register(h);
  const v = verifier();
  const { location } = await approve(h, client.client_id, v);
  const exchange = () => h.sendBearer('POST', '/v1/connector-oauth/token', form({ grant_type: 'authorization_code', code: location.searchParams.get('code'), redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: v }));
  const first = (await exchange()).json();
  const second = await exchange();
  assert.equal(second.status, 400);
  assert.equal(second.json().error, 'invalid_grant');
  const introspected = (await h.sendBearer('POST', '/v1/connector-oauth/introspect', form({ token: first.access_token }))).json();
  assert.equal(introspected.active, false);
});

test('the code exchange checks the verifier, the redirect URI, the client and expiry', async (t) => {
  const h = await harness(t);
  const { client } = await register(h);
  const { client: otherClient } = await register(h);
  const v = verifier();
  const { location } = await approve(h, client.client_id, v);
  const code = location.searchParams.get('code');
  const tryExchange = (fields) => h.sendBearer('POST', '/v1/connector-oauth/token', form({ grant_type: 'authorization_code', code, redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: v, ...fields }));
  assert.equal((await tryExchange({ code_verifier: verifier() })).json().error, 'invalid_grant');
  assert.equal((await tryExchange({ redirect_uri: 'https://claude.ai/other' })).json().error, 'invalid_grant');
  assert.equal((await tryExchange({ client_id: otherClient.client_id })).json().error, 'invalid_grant');
  assert.equal((await tryExchange({ code_verifier: 'short' })).json().error, 'invalid_request');
  h.state.now = new Date(h.state.now.getTime() + 6 * 60 * 1000);
  assert.equal((await tryExchange({})).json().error, 'invalid_grant', 'codes expire after five minutes');
});

test('a refresh token works once; replaying a rotated one revokes the grant', async (t) => {
  const h = await harness(t);
  const { client, tokens } = await connect(h);
  const refresh = (token) => h.sendBearer('POST', '/v1/connector-oauth/token', form({ grant_type: 'refresh_token', refresh_token: token, client_id: client.client_id }));
  const next = (await refresh(tokens.refresh_token)).json();
  const replay = await refresh(tokens.refresh_token);
  assert.equal(replay.json().error, 'invalid_grant');
  assert.equal((await refresh(next.refresh_token)).json().error, 'invalid_grant', 'the whole grant is revoked');
  assert.equal((await h.sendBearer('POST', '/v1/connector-oauth/introspect', form({ token: next.access_token }))).json().active, false);
  assert.ok(h.audit.some((e) => e.reason === 'refresh_reused'));
});

test('access tokens expire, and a connector cannot use or inspect another connector\'s tokens', async (t) => {
  const h = await harness(t);
  const { client, tokens } = await connect(h);
  h.state.principal = { endpoint_id: 'ep_other', owner_id: OPERATOR };
  assert.equal((await h.sendBearer('POST', '/v1/connector-oauth/introspect', form({ token: tokens.access_token }))).json().active, false);
  const refresh = await h.sendBearer('POST', '/v1/connector-oauth/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id }));
  assert.equal(refresh.status, 401);
  assert.equal(refresh.json().error, 'invalid_client');
  h.state.principal = AGENT;
  h.state.now = new Date(h.state.now.getTime() + ACCESS_TTL_MS + 1000);
  assert.equal((await h.sendBearer('POST', '/v1/connector-oauth/introspect', form({ token: tokens.access_token }))).json().active, false);
});

test('token requests with an unknown grant type or a wider scope are refused', async (t) => {
  const h = await harness(t);
  const { client } = await register(h);
  assert.equal((await h.sendBearer('POST', '/v1/connector-oauth/token', form({ grant_type: 'client_credentials', client_id: client.client_id }))).json().error, 'unsupported_grant_type');
  assert.equal((await h.sendBearer('POST', '/v1/connector-oauth/token', form({ grant_type: 'refresh_token', refresh_token: 'x', client_id: client.client_id, scope: 'admin' }))).json().error, 'invalid_scope');
  assert.equal((await h.sendBearer('GET', '/v1/connector-oauth/token')).status, 405);
});

test('client names are escaped on the consent page', async (t) => {
  const h = await harness(t);
  const { client } = await register(h, { client_name: '<script>alert(1)</script>', redirect_uris: [CALLBACK] });
  const res = await h.sendPublic('GET', `/v1/connector-oauth/authorize?${authorizeQuery(client.client_id, verifier())}`);
  assert.ok(!res.body.includes('<script>alert(1)</script>'));
  assert.ok(res.body.includes(escapeHtml('<script>alert(1)</script>')));
});

test('safeReturnTo only allows the consent page on this origin', () => {
  assert.equal(safeReturnTo('/v1/connector-oauth/authorize?a=1', O), '/v1/connector-oauth/authorize?a=1');
  for (const bad of [null, '', '/', '/v1/connector-oauth/authorize', 'https://evil.test/v1/connector-oauth/authorize?a=1', '//evil.test/x', '/v1/connector-oauth/authorize/../x?a', '/v1/connector-oauth/authorize?a=\\b', '/v1/connector-oauth/authorize? x']) {
    assert.equal(safeReturnTo(bad, O), null, String(bad));
  }
});
