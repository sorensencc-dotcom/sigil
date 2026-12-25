// Remote MCP server for Sigil rooms, for use as a Claude custom connector.
//
// Streamable HTTP (JSON responses, stateless) at /mcp/rooms, gated by OAuth 2.1
// access tokens that the relay issues after the relay's owner signs in and
// approves the app on the relay's consent page. This server is the OAuth
// authorization server as far as the client can see: it publishes the
// metadata, and its /oauth/register and /oauth/token endpoints pass the
// requests through to the relay, which keeps clients, grants and tokens. The
// browser step goes straight to the relay's /v1/connector-oauth/authorize page,
// where the owner's existing sign-in session lives.
//
// Room actions run as this connector's own agent endpoint (its identity key
// signs every post). A token only says the owner allowed this app to use them.
// Only the four room tools are offered: no task dispatch.

import crypto from 'node:crypto';
import http from 'node:http';
import { guardRequest } from '../../relay/v1/http-guard.mjs';
import { MCP_TOOL_DEFINITIONS_VERSION, TOOL_DEFS, createMcpDispatcher, deepFreeze } from './mcp-handler.mjs';
import { isExactLoopbackHost } from '../../contracts/v1/loopback-host.mjs';

export const ROOMS_MCP_PATH = '/mcp/rooms';
export const ROOMS_SCOPE = 'rooms';
export const ROOMS_TOOL_NAMES = Object.freeze(['list_rooms', 'read_room', 'post_message', 'list_mentions']);
export const ROOMS_TOOLS = deepFreeze(TOOL_DEFS.filter((tool) => ROOMS_TOOL_NAMES.includes(tool.name)));
export const ROOMS_ANNOTATIONS = deepFreeze({
  list_rooms: { title: 'List rooms', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  read_room: { title: 'Read room', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  list_mentions: { title: 'List mentions', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  post_message: { title: 'Post message', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
});

const DEFAULT_ALLOWED_ORIGINS = Object.freeze(['https://claude.ai', 'https://claude.com']);
const MAX_MCP_BODY = 1024 * 1024;
const MAX_OAUTH_BODY = 16 * 1024;
const CACHE_LIMIT = 1000;

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

function sendJson(response, status, body, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  response.end(JSON.stringify(body));
}

function readBody(request, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { code: 'BODY_TOO_LARGE' }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function httpsOrigin(value, label) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${label} must be an absolute URL`); }
  const loopback = isExactLoopbackHost(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new Error(`${label} must use https`);
  if (url.username || url.password || url.search || url.hash) throw new Error(`${label} must not carry credentials, a query or a fragment`);
  return url;
}

export function createRoomsMcpHttpServer({
  runtime,
  relayUrl,
  relayToken,
  publicUrl,
  authorizeUrl,
  allowedOrigins = DEFAULT_ALLOWED_ORIGINS,
  fetchImpl = globalThis.fetch,
  relayTimeoutMs = 8000,
  tokenCacheMs = 30_000,
  now = () => Date.now(),
  logger = null,
}) {
  if (!runtime) throw new Error('runtime is required');
  if (!relayUrl || !relayToken) throw new Error('relayUrl and relayToken are required');
  const publicOrigin = httpsOrigin(publicUrl, 'publicUrl').origin;
  const authorizeEndpoint = httpsOrigin(authorizeUrl, 'authorizeUrl').href;
  const relayBase = String(relayUrl).replace(/\/$/, '');
  const resource = `${publicOrigin}${ROOMS_MCP_PATH}`;
  const resourceMetadataUrl = `${publicOrigin}/.well-known/oauth-protected-resource${ROOMS_MCP_PATH}`;
  const origins = new Set([...allowedOrigins, publicOrigin]);
  const dispatchers = new Map();
  function getDispatcher(url) {
    const readOnlyParam = url.searchParams.get('read_only');
    const readOnly = readOnlyParam === 'true' || readOnlyParam === '1';
    const toolsetsParam = url.searchParams.get('toolsets') ?? '';
    const toolsets = toolsetsParam.split(',').map((s) => s.trim()).filter(Boolean);
    const key = `${readOnly ? 'ro' : 'rw'}:${toolsets.join(',')}`;
    let d = dispatchers.get(key);
    if (!d) {
      d = createMcpDispatcher(runtime, {
        tools: ROOMS_TOOLS,
        annotations: ROOMS_ANNOTATIONS,
        serverInfo: { name: 'sigil-rooms', version: MCP_TOOL_DEFINITIONS_VERSION },
        readOnly,
        ...(toolsetsParam !== '' ? { toolsets: toolsets.length ? toolsets : ['__none__'] } : {}),
      });
      dispatchers.set(key, d);
    }
    return d;
  }
  const tokenCache = new Map();

  const protectedResource = {
    resource,
    authorization_servers: [publicOrigin],
    scopes_supported: [ROOMS_SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'Sigil rooms',
  };
  const authorizationServer = {
    issuer: publicOrigin,
    authorization_endpoint: authorizeEndpoint,
    token_endpoint: `${publicOrigin}/oauth/token`,
    registration_endpoint: `${publicOrigin}/oauth/register`,
    scopes_supported: [ROOMS_SCOPE],
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
  };

  function relayCall(path, { body, contentType }) {
    return fetchImpl(`${relayBase}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${relayToken}`, 'content-type': contentType, accept: 'application/json' },
      body,
      signal: AbortSignal.timeout(relayTimeoutMs),
    });
  }

  async function proxyOAuth(request, response, relayPath) {
    let body;
    try { body = await readBody(request, MAX_OAUTH_BODY); } catch { return sendJson(response, 413, { error: 'invalid_request', error_description: 'Request body too large' }); }
    const type = String(request.headers['content-type'] ?? '');
    const contentType = type.includes('application/json') ? 'application/json' : 'application/x-www-form-urlencoded';
    let upstream;
    try { upstream = await relayCall(relayPath, { body, contentType }); } catch (cause) {
      logger?.warn?.({ event: 'rooms_mcp.oauth_proxy_failed', path: relayPath, reason: cause?.name ?? 'error' });
      return sendJson(response, 503, { error: 'temporarily_unavailable', error_description: 'The relay did not answer' });
    }
    const text = await upstream.text();
    response.writeHead(upstream.status, { 'content-type': 'application/json', 'cache-control': 'no-store', pragma: 'no-cache' });
    response.end(text);
  }

  function unauthorized(response, error, description) {
    const params = [`resource_metadata="${resourceMetadataUrl}"`, `scope="${ROOMS_SCOPE}"`];
    if (error) params.push(`error="${error}"`, `error_description="${description}"`);
    response.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store', 'www-authenticate': `Bearer ${params.join(', ')}` });
    response.end(JSON.stringify({ error: error ?? 'unauthorized', error_description: description ?? 'Sign in to use Sigil rooms' }));
  }

  // Returns true (valid), false (invalid) or null (could not check).
  async function checkToken(token) {
    const key = sha256(token);
    const cached = tokenCache.get(key);
    const at = now();
    if (cached && cached.until > at) return true;
    tokenCache.delete(key);
    let result;
    try {
      const upstream = await relayCall('/v1/connector-oauth/introspect', { body: new URLSearchParams({ token }).toString(), contentType: 'application/x-www-form-urlencoded' });
      if (!upstream.ok) return null;
      result = await upstream.json();
    } catch { return null; }
    if (!result?.active) return false;
    const scopes = String(result.scope ?? '').split(' ');
    if (!scopes.includes(ROOMS_SCOPE)) return false;
    if (result.aud !== undefined && result.aud !== resource) return false;
    const expMs = Number(result.exp) * 1000;
    if (!Number.isFinite(expMs) || expMs <= at) return false;
    if (tokenCache.size >= CACHE_LIMIT) tokenCache.delete(tokenCache.keys().next().value);
    tokenCache.set(key, { until: Math.min(at + tokenCacheMs, expMs) });
    return true;
  }

  async function handleMcp(request, response, url) {
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Use POST; this server does not open event streams or keep sessions' } }));
      return;
    }
    const origin = request.headers.origin;
    if (origin !== undefined && !origins.has(origin)) return sendJson(response, 403, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Origin not allowed' } });
    const match = /^Bearer ([^\s]+)$/i.exec(String(request.headers.authorization ?? ''));
    if (!match) return unauthorized(response);
    const valid = await checkToken(match[1]);
    if (valid === null) return sendJson(response, 503, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Could not check sign-in with the relay; try again' } });
    if (!valid) return unauthorized(response, 'invalid_token', 'The access token is invalid or expired');

    let message;
    try { message = JSON.parse(await readBody(request, MAX_MCP_BODY)); } catch (cause) {
      if (cause?.code === 'BODY_TOO_LARGE') return sendJson(response, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } });
      return sendJson(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } });
    }
    const batch = Array.isArray(message);
    const items = batch ? message : [message];
    if (items.length === 0 || items.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) {
      return sendJson(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
    }
    const dispatch = getDispatcher(url);
    const replies = [];
    for (const item of items) {
      if (typeof item.method !== 'string') continue; // a response or an error from the client: nothing to answer
      const reply = await dispatch(item);
      if (reply) replies.push(reply);
    }
    if (replies.length === 0) { response.writeHead(202); response.end(); return; }
    sendJson(response, 200, batch ? replies : replies[0]);
  }

  async function handle(request, response) {
    const url = new URL(request.url, 'http://localhost');
    const { pathname } = url;
    try {
      if (pathname === ROOMS_MCP_PATH) return await handleMcp(request, response, url);
      if (request.method === 'GET' && (pathname === '/.well-known/oauth-protected-resource' || pathname === `/.well-known/oauth-protected-resource${ROOMS_MCP_PATH}`)) {
        return sendJson(response, 200, protectedResource, { 'cache-control': 'max-age=300' });
      }
      if (request.method === 'GET' && (pathname === '/.well-known/oauth-authorization-server' || pathname === `/.well-known/oauth-authorization-server${ROOMS_MCP_PATH}`)) {
        return sendJson(response, 200, authorizationServer, { 'cache-control': 'max-age=300' });
      }
      if (pathname === '/oauth/register' || pathname === '/oauth/token') {
        if (request.method !== 'POST') return sendJson(response, 405, { error: 'invalid_request', error_description: 'Use POST' }, { allow: 'POST' });
        return await proxyOAuth(request, response, pathname === '/oauth/register' ? '/v1/connector-oauth/register' : '/v1/connector-oauth/token');
      }
      if (request.method === 'GET' && pathname === '/healthz') return sendJson(response, 200, { ok: true });
      return sendJson(response, 404, { error: 'not_found' });
    } catch (cause) {
      logger?.error?.({ event: 'rooms_mcp.request_failed', reason: cause?.message });
      if (!response.headersSent) sendJson(response, 500, { error: 'server_error' });
      else response.end();
    }
  }

  const server = http.createServer(guardRequest(handle, { logger: logger ?? console }));
  return { server, handle, metadata: { protectedResource, authorizationServer } };
}
