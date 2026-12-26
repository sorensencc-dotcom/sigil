// Connector OAuth: the relay is the OAuth 2.1 authorization server for remote
// MCP connectors (Phase 8 of the rooms design). Two halves:
//
// - Bearer routes, called only by a connector authenticated as its own agent
//   endpoint: client registration (RFC 7591), the token endpoint (code with
//   PKCE S256, refresh with rotation) and token introspection (RFC 7662).
//   The connector proxies a client's register and token calls here, so
//   every client and grant is bound to that connector's endpoint.
// - The authorize page on the public listener. It reuses the relay's own
//   cookie sign-in: with no session it offers the sign-in providers and comes
//   back here afterwards; with a session it shows a consent page naming the
//   client, the agent it will act as and what it may do. Only the relay
//   operator can approve.
import crypto from 'node:crypto';
import { checkStartOrigin } from './oauth/csrf.mjs';
import { isExactLoopbackHost } from '../../contracts/v1/loopback-host.mjs';

export const CONNECTOR_SCOPE = 'rooms';
export const ACCESS_TTL_MS = 60 * 60 * 1000;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const CODE_TTL_MS = 5 * 60 * 1000;
export const MAX_CLIENTS_PER_ENDPOINT = 20;
export const AUTHORIZE_PATH = '/v1/connector-oauth/authorize';
const LIMITS = { connector_oauth_register: 10, connector_oauth_token: 120 };

export const sha256Hex = (value) => crypto.createHash('sha256').update(value).digest('hex');
const newSecret = () => crypto.randomBytes(32).toString('base64url');
const newId = (prefix) => `${prefix}_${crypto.randomBytes(16).toString('hex')}`;

// A redirect URI must be absolute, https (or http on a loopback host, for
// local MCP clients), without a fragment or credentials.
export function validRedirectUri(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2000) return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && isExactLoopbackHost(url.hostname);
}

// RFC 7636: 43 to 128 unreserved characters.
const validVerifier = (value) => typeof value === 'string' && /^[A-Za-z0-9\-._~]{43,128}$/.test(value);
const validChallenge = (value) => typeof value === 'string' && /^[A-Za-z0-9\-_]{43}$/.test(value);
export const pkceChallenge = (verifier) => crypto.createHash('sha256').update(verifier).digest('base64url');

function scopeOk(requested) {
  if (requested === undefined || requested === null || requested === '') return true;
  return String(requested).split(' ').filter(Boolean).every((s) => s === CONNECTOR_SCOPE);
}

const sendJson = (response, status, body, headers = {}) => {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', pragma: 'no-cache', ...headers });
  response.end(JSON.stringify(body));
};
const oauthError = (response, status, error, description) => sendJson(response, status, { error, error_description: description });

async function readParams(request, readBody, maxBytes = 16 * 1024) {
  const raw = await readBody(request, maxBytes);
  const type = String(request.headers['content-type'] ?? '');
  if (type.includes('application/json')) {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Object.assign(new Error('Body must be an object'), { code: 'INVALID_BODY' });
    return parsed;
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

function windowStart(now) {
  return new Date(Math.floor(now.getTime() / 60_000) * 60_000).toISOString();
}

// ---------------------------------------------------------------------------
// Bearer routes (connector -> relay)

export function createConnectorOAuthBearerRoutes({ store, repository, readBody, isAgent, now = () => new Date(), logger = null }) {
  const quota = async (kind, endpointId) => {
    if (!repository?.reserveRateLimit) return true;
    const result = await repository.reserveRateLimit(kind, endpointId, windowStart(now()), LIMITS[kind]);
    return result?.allowed !== false;
  };
  const audit = (event) => {
    const pending = repository?.recordAuditEvent?.({ ...event, now: now() });
    if (pending?.catch) pending.catch((error) => logger?.warn?.({ event: 'connector_oauth.audit_failed', error: error?.message }));
  };

  async function register(request, response, principal) {
    let body;
    try { body = await readParams(request, readBody); } catch { return oauthError(response, 400, 'invalid_client_metadata', 'Body must be a JSON object'); }
    const redirectUris = body.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length < 1 || redirectUris.length > 5 || !redirectUris.every(validRedirectUri)) {
      return oauthError(response, 400, 'invalid_redirect_uri', 'redirect_uris must list 1 to 5 https URLs (http only on loopback)');
    }
    const authMethod = body.token_endpoint_auth_method ?? 'none';
    if (authMethod !== 'none') return oauthError(response, 400, 'invalid_client_metadata', 'Only public clients (token_endpoint_auth_method "none") are supported');
    const grantTypes = body.grant_types ?? ['authorization_code', 'refresh_token'];
    if (!Array.isArray(grantTypes) || !grantTypes.every((g) => g === 'authorization_code' || g === 'refresh_token')) {
      return oauthError(response, 400, 'invalid_client_metadata', 'grant_types may only be authorization_code and refresh_token');
    }
    const responseTypes = body.response_types ?? ['code'];
    if (!Array.isArray(responseTypes) || !responseTypes.every((r) => r === 'code')) return oauthError(response, 400, 'invalid_client_metadata', 'response_types may only be code');
    const rawName = typeof body.client_name === 'string' ? body.client_name.trim() : '';
    const clientName = (rawName || 'MCP client').slice(0, 100);
    if (!(await quota('connector_oauth_register', principal.endpoint_id))) return oauthError(response, 429, 'temporarily_unavailable', 'Too many registrations; try again in a minute');
    if ((await store.countClients(principal.endpoint_id)) >= MAX_CLIENTS_PER_ENDPOINT) {
      return oauthError(response, 400, 'invalid_client_metadata', 'This connector has reached its client limit');
    }
    const clientId = newId('coc');
    const issuedAt = now();
    await store.insertClient({ clientId, endpointId: principal.endpoint_id, clientName, redirectUris, now: issuedAt });
    audit({ eventType: 'connector_oauth.client_registered', subjectId: clientId, endpointId: principal.endpoint_id, outcome: 'success', payload: { client_name: clientName } });
    return sendJson(response, 201, {
      client_id: clientId,
      client_id_issued_at: Math.floor(issuedAt.getTime() / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  }

  const issueTokens = () => {
    const access = newSecret();
    const refresh = newSecret();
    const t = now().getTime();
    return {
      access, refresh,
      hashes: { accessHash: sha256Hex(access), refreshHash: sha256Hex(refresh), accessExpiresAt: new Date(t + ACCESS_TTL_MS), refreshExpiresAt: new Date(t + REFRESH_TTL_MS) },
    };
  };
  const tokenResponse = (response, issued, scope) => sendJson(response, 200, {
    access_token: issued.access, token_type: 'Bearer', expires_in: ACCESS_TTL_MS / 1000, refresh_token: issued.refresh, scope,
  });

  async function token(request, response, principal) {
    let params;
    try { params = await readParams(request, readBody); } catch { return oauthError(response, 400, 'invalid_request', 'Unreadable token request'); }
    if (!(await quota('connector_oauth_token', principal.endpoint_id))) return oauthError(response, 429, 'temporarily_unavailable', 'Too many token requests; try again in a minute');
    const client = typeof params.client_id === 'string' ? await store.getClient(params.client_id) : null;
    if (!client || client.endpoint_id !== principal.endpoint_id) return oauthError(response, 401, 'invalid_client', 'Unknown client');
    if (!scopeOk(params.scope)) return oauthError(response, 400, 'invalid_scope', `The only scope is "${CONNECTOR_SCOPE}"`);

    if (params.grant_type === 'authorization_code') {
      if (typeof params.code !== 'string' || !params.code || typeof params.redirect_uri !== 'string' || !validVerifier(params.code_verifier)) {
        return oauthError(response, 400, 'invalid_request', 'code, redirect_uri and a valid code_verifier are required');
      }
      const issued = issueTokens();
      const result = await store.redeemCode({
        codeHash: sha256Hex(params.code), clientId: client.client_id, endpointId: principal.endpoint_id, now: now(),
        tokens: {
          ...issued.hashes,
          check: (row) => row.redirect_uri === params.redirect_uri && pkceChallenge(params.code_verifier) === row.code_challenge
            && (!params.resource || !row.resource || params.resource === row.resource),
        },
      });
      if (result.outcome === 'reused') {
        audit({ eventType: 'connector_oauth.grant_revoked', subjectId: client.client_id, endpointId: principal.endpoint_id, outcome: 'rejected', reason: 'code_reused' });
        return oauthError(response, 400, 'invalid_grant', 'Authorization code already used; the grant has been revoked');
      }
      if (result.outcome !== 'ok') return oauthError(response, 400, 'invalid_grant', 'Authorization code is invalid or expired');
      return tokenResponse(response, issued, result.grant.scope);
    }

    if (params.grant_type === 'refresh_token') {
      if (typeof params.refresh_token !== 'string' || !params.refresh_token) return oauthError(response, 400, 'invalid_request', 'refresh_token is required');
      const issued = issueTokens();
      const result = await store.rotateRefresh({ refreshHash: sha256Hex(params.refresh_token), clientId: client.client_id, endpointId: principal.endpoint_id, now: now(), tokens: issued.hashes });
      if (result.outcome === 'reused') {
        audit({ eventType: 'connector_oauth.grant_revoked', subjectId: client.client_id, endpointId: principal.endpoint_id, outcome: 'rejected', reason: 'refresh_reused' });
        return oauthError(response, 400, 'invalid_grant', 'Refresh token already used; the grant has been revoked');
      }
      if (result.outcome !== 'ok') return oauthError(response, 400, 'invalid_grant', 'Refresh token is invalid or expired');
      return tokenResponse(response, issued, result.grant.scope);
    }

    return oauthError(response, 400, 'unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
  }

  async function introspect(request, response, principal) {
    let params;
    try { params = await readParams(request, readBody, 4096); } catch { return oauthError(response, 400, 'invalid_request', 'Unreadable introspection request'); }
    if (typeof params.token !== 'string' || !params.token) return sendJson(response, 200, { active: false });
    const row = await store.lookupAccessToken(sha256Hex(params.token), now());
    // A connector can only learn about its own tokens.
    if (!row || row.endpoint_id !== principal.endpoint_id) return sendJson(response, 200, { active: false });
    return sendJson(response, 200, {
      active: true,
      scope: row.scope,
      client_id: row.client_id,
      sub: row.human_id,
      exp: Math.floor(new Date(row.expires_at).getTime() / 1000),
      ...(row.resource ? { aud: row.resource } : {}),
    });
  }

  const ROUTES = { '/v1/connector-oauth/register': register, '/v1/connector-oauth/token': token, '/v1/connector-oauth/introspect': introspect };

  return async function handleConnectorOAuthBearerRoute({ request, response, parsedUrl, principal }) {
    const handler = ROUTES[parsedUrl.pathname];
    if (!handler) return false;
    if (request.method !== 'POST') { sendJson(response, 405, { error: 'invalid_request', error_description: 'Use POST' }, { allow: 'POST' }); return true; }
    // Only a connector's own agent identity may call these. A human session
    // or a human bearer token is refused.
    if (!principal || principal.human_id || !(await isAgent(principal))) {
      sendJson(response, 403, { error: 'access_denied', error_description: 'Only a connector agent endpoint may call this route' });
      return true;
    }
    try {
      await handler(request, response, principal);
    } catch (error) {
      if (error?.code === 'REQUEST_TOO_LARGE') { if (!response.headersSent) oauthError(response, 413, 'invalid_request', 'Request body too large'); return true; }
      throw error;
    }
    return true;
  };
}

// ---------------------------------------------------------------------------
// Authorize page (browser -> public listener)

export const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const PAGE_STYLE = 'body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#f6f6f4;color:#1d1d1b;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}'
  + 'main{background:#fff;border:1px solid #e3e3df;border-radius:12px;padding:32px;max-width:420px;width:calc(100% - 48px)}'
  + 'h1{font-size:20px;margin:0 0 12px}p,li{line-height:1.5;font-size:15px}ul{padding-left:20px}'
  + '.actions{display:flex;gap:12px;margin-top:24px}button{font:inherit;padding:10px 18px;border-radius:8px;border:1px solid #c9c9c4;background:#fff;cursor:pointer}'
  + 'button.primary{background:#1d1d1b;color:#fff;border-color:#1d1d1b}.muted{color:#6b6b66;font-size:13px}';

function sendPage(response, status, { title, body, formActions = [] }) {
  const formAction = ["'self'", ...new Set(formActions)].join(' ');
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  });
  response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${PAGE_STYLE}</style></head><body><main>${body}</main></body></html>`);
}
const errorPage = (response, status, message) => sendPage(response, status, { title: 'Cannot connect', body: `<h1>Cannot connect this app</h1><p>${escapeHtml(message)}</p>` });

function redirectWith(response, redirectUri, params) {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, value);
  response.writeHead(302, { location: url.toString(), 'cache-control': 'no-store' });
  response.end();
}

const PROVIDER_LABELS = { github: 'GitHub', google: 'Google' };

function providerOrigin(provider) {
  try {
    return new URL(provider.authorizeUrl({ state: 'x', nonce: 'x', codeChallenge: 'x', redirectUri: 'https://x.invalid/' })).origin;
  } catch {
    return null;
  }
}

const AUTHORIZE_FIELDS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'];

export function createConnectorAuthorizeRoute({ store, providers = {}, publicOrigin, operatorHumanId, readBody, now = () => new Date(), repository = null, logger = null }) {
  // Validates a request. Returns { client, agent, params } or writes the reply
  // and returns null. Until the client and redirect URI are known good, an
  // error is shown here and never sent to the redirect URI.
  async function resolve(response, params) {
    const client = typeof params.client_id === 'string' && params.client_id ? await store.getClient(params.client_id) : null;
    if (!client) { errorPage(response, 400, 'This app is not registered with this relay. Remove the connector and add it again.'); return null; }
    if (typeof params.redirect_uri !== 'string' || !client.redirect_uris.includes(params.redirect_uri)) {
      errorPage(response, 400, 'The return address in this request does not match the app\'s registration.');
      return null;
    }
    const agent = await store.getAgentEndpoint(client.endpoint_id);
    if (!agent || agent.kind !== 'agent' || agent.status !== 'active') { errorPage(response, 400, 'The connector this app uses is not active on this relay.'); return null; }
    const fail = (error, description) => { redirectWith(response, params.redirect_uri, { error, error_description: description, state: params.state }); return null; };
    if (params.response_type !== 'code') return fail('unsupported_response_type', 'response_type must be code');
    if (params.code_challenge_method !== 'S256' || !validChallenge(params.code_challenge)) return fail('invalid_request', 'PKCE with S256 is required');
    if (!scopeOk(params.scope)) return fail('invalid_scope', `The only scope is "${CONNECTOR_SCOPE}"`);
    if (params.resource !== undefined && params.resource !== '' && !validRedirectUri(params.resource)) return fail('invalid_target', 'resource must be an absolute https URL');
    return { client, agent };
  }

  function signInPage(response, parsedUrl) {
    const returnTo = `${parsedUrl.pathname}${parsedUrl.search}`;
    const names = Object.keys(providers);
    const buttons = names.map((name) => `<form method="post" action="/v1/auth/oauth/${escapeHtml(name)}/start"><input type="hidden" name="return_to" value="${escapeHtml(returnTo)}"><button class="primary" type="submit">Continue with ${escapeHtml(PROVIDER_LABELS[name] ?? name)}</button></form>`).join('');
    sendPage(response, 200, {
      title: 'Sign in to Sigil rooms',
      body: `<h1>Sign in to Sigil rooms</h1><p>Sign in to connect this app to your rooms.</p><div class="actions">${buttons || '<p>No sign-in method is set up on this relay.</p>'}</div>`,
      formActions: names.map((name) => providerOrigin(providers[name])).filter(Boolean),
    });
  }

  function consentPage(response, { client, agent, params }) {
    const hidden = AUTHORIZE_FIELDS.filter((f) => typeof params[f] === 'string' && params[f] !== '')
      .map((f) => `<input type="hidden" name="${f}" value="${escapeHtml(params[f])}">`).join('');
    const appName = escapeHtml(client.client_name);
    const agentName = escapeHtml(agent.display_name);
    const returnHost = escapeHtml(new URL(params.redirect_uri).host);
    sendPage(response, 200, {
      title: `Connect ${client.client_name}`,
      body: `<h1>Allow ${appName} to use your Sigil rooms?</h1>`
        + `<p>${appName} will act as <strong>${agentName}</strong>. It can:</p>`
        + `<ul><li>see the rooms ${agentName} has been invited to, and read their messages</li><li>post messages in those rooms as ${agentName}</li><li>see messages that mention ${agentName}</li></ul>`
        + `<p class="muted">It cannot see other rooms or act as you. You'll go back to ${returnHost}.</p>`
        + `<form method="post" action="${AUTHORIZE_PATH}">${hidden}<div class="actions"><button class="primary" type="submit" name="decision" value="allow">Allow</button><button type="submit" name="decision" value="deny">Cancel</button></div></form>`,
      formActions: [new URL(params.redirect_uri).origin],
    });
  }

  return async function handleConnectorAuthorizeRoute({ request, response, parsedUrl, principal }) {
    if (parsedUrl.pathname !== AUTHORIZE_PATH) return false;
    if (request.method === 'GET') {
      const params = Object.fromEntries(parsedUrl.searchParams);
      const resolved = await resolve(response, params);
      if (!resolved) return true;
      if (!principal) { signInPage(response, parsedUrl); return true; }
      if (principal.human_id !== operatorHumanId) { errorPage(response, 403, 'Only the owner of this relay can connect apps to it.'); return true; }
      consentPage(response, { ...resolved, params });
      return true;
    }
    if (request.method !== 'POST') { errorPage(response, 405, 'Unsupported request.'); return true; }
    if (!checkStartOrigin(request, publicOrigin)) { errorPage(response, 403, 'This request did not come from the consent page.'); return true; }
    if (!principal) { errorPage(response, 401, 'Your sign-in has ended. Start connecting the app again.'); return true; }
    if (principal.human_id !== operatorHumanId) { errorPage(response, 403, 'Only the owner of this relay can connect apps to it.'); return true; }
    let params;
    try { params = await readParams(request, readBody); } catch (error) { errorPage(response, error?.code === 'REQUEST_TOO_LARGE' ? 413 : 400, 'Unreadable request.'); return true; }
    const resolved = await resolve(response, params);
    if (!resolved) return true;
    if (params.decision !== 'allow') {
      redirectWith(response, params.redirect_uri, { error: 'access_denied', error_description: 'The request was declined', state: params.state });
      return true;
    }
    const code = newSecret();
    const issuedAt = now();
    const grantId = newId('cog');
    await store.createGrantWithCode({
      grantId, clientId: resolved.client.client_id, endpointId: resolved.client.endpoint_id, humanId: principal.human_id,
      scope: CONNECTOR_SCOPE, resource: params.resource || null, codeHash: sha256Hex(code), redirectUri: params.redirect_uri,
      codeChallenge: params.code_challenge, expiresAt: new Date(issuedAt.getTime() + CODE_TTL_MS), now: issuedAt,
    });
    const pending = repository?.recordAuditEvent?.({ eventType: 'connector_oauth.granted', subjectId: grantId, actorHumanId: principal.human_id, endpointId: resolved.client.endpoint_id, outcome: 'success', payload: { client_id: resolved.client.client_id }, now: issuedAt });
    if (pending?.catch) pending.catch((error) => logger?.warn?.({ event: 'connector_oauth.audit_failed', error: error?.message }));
    redirectWith(response, params.redirect_uri, { code, state: params.state });
    return true;
  };
}

// Sign-in hands back to the authorize page through return_to. Only that page
// is allowed, so the parameter cannot become an open redirect.
export function safeReturnTo(value, publicOrigin) {
  if (typeof value !== 'string' || value.length > 4096 || !value.startsWith(`${AUTHORIZE_PATH}?`) || /[\\\s]/.test(value)) return null;
  let url;
  try { url = new URL(value, publicOrigin); } catch { return null; }
  if (url.origin !== publicOrigin || url.pathname !== AUTHORIZE_PATH) return null;
  return `${url.pathname}${url.search}`;
}
