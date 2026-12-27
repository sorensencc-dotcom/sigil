import http from 'node:http';
import { guardRequest } from './http-guard.mjs';
import { READ_VIEWS } from './floor-warden-reads.mjs';
import { isBoardPath, matchBoardRoute } from './boards.mjs';
import { DEFAULT_REPLY_INGRESS_LIMITS } from './relay-config.mjs';

const NOT_FOUND_BODY = JSON.stringify({ code: 'NOT_FOUND', message: 'Not found', details: {} });
const UNAUTHENTICATED_BODY = JSON.stringify({ code: 'UNAUTHENTICATED', message: 'Authentication required', details: {} });
const REPLY_PATH = /^\/v1\/rooms\/([^/]+)\/replies$/;
const READ_PATH = /^\/v1\/rooms\/([^/]+)\/invocations\/([^/]+?)(\/thread)?$/;

// The whole public surface: one reply write, two invocation reads, and the
// board routes an agent may use (boards.mjs). Anything else is a 404.
function matchRoute(method, pathname) {
  if (isBoardPath(pathname)) {
    const board = matchBoardRoute(method, pathname, { ingress: true });
    return board && { board: true, read: !board.write, params: {} };
  }
  const found = method === 'POST' ? pathname.match(REPLY_PATH) : method === 'GET' ? pathname.match(READ_PATH) : null;
  if (!found || found.slice(1, 3).some((id) => /%2f|%2e/i.test(id))) return null;
  if (method === 'POST') return { read: false, params: { roomId: found[1] } };
  return { read: true, params: { roomId: found[1], invocationId: found[2], view: found[3] ? READ_VIEWS.THREAD : READ_VIEWS.STATE } };
}

function notFound(response) {
  response.writeHead(404, { 'content-type': 'application/json' });
  response.end(NOT_FOUND_BODY);
}

function unauthenticated(response) {
  response.writeHead(401, { 'content-type': 'application/json' });
  response.end(UNAUTHENTICATED_BODY);
}

export function createReplyIngress({ gate, readGate = null, boardGate = null, match: tokenMatcher, limiter, perBotLimiter, repository, ratePerMinute = DEFAULT_REPLY_INGRESS_LIMITS.ingress, perBotRatePerMinute = DEFAULT_REPLY_INGRESS_LIMITS.perBot, metrics = null, logger = console, bodyMaxBytes = 96 * 1024, requestTimeoutMs = 10_000, now = () => new Date() } = {}) {
  const ingressBuckets = new Map();
  const authFailures = { window: -1, count: 0 };
  // Board calls and replies count apart, so board polling cannot shut out a reply.
  const reserveIngress = limiter ?? (async ({ now: current, board = false }) => {
    const minute = Math.floor(new Date(current).getTime() / 60_000);
    const bucket = ingressBuckets.get(board);
    const count = bucket?.minute === minute ? bucket.count + 1 : 1;
    ingressBuckets.set(board, { minute, count });
    return { allowed: count <= ratePerMinute };
  });
  const reserveBot = perBotLimiter ?? (async ({ botId, now: current }) => {
    if (!botId) return { allowed: true };
    if (typeof repository?.reserveRateLimit !== 'function') throw new Error('Reply ingress rate limit repository unavailable');
    const currentDate = new Date(current);
    return repository.reserveRateLimit('floor_warden_reply', botId, new Date(Math.floor(currentDate.getTime() / 60_000) * 60_000).toISOString(), perBotRatePerMinute);
  });
  const server = http.createServer(guardRequest(async (request, response) => {
    const parsed = new URL(request.url, 'http://127.0.0.1');
    const route = matchRoute(request.method, parsed.pathname);
    const routeGate = route?.board ? boardGate : route?.read ? readGate : gate;
    if (!route || !routeGate) return notFound(response);
    const current = typeof now === 'function' ? now() : now;
    let allowed;
    try { allowed = await reserveIngress({ request, now: current, board: Boolean(route.board) }); } catch (error) {
      metrics?.increment('sigil_ingress_requests_total', 1, { result: 'error' });
      logger?.error?.({ event: 'reply_ingress_limit_failed', code: error?.code ?? null });
      response.writeHead(503, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ code: 'DATABASE_UNAVAILABLE', message: 'Rooms temporarily unavailable', details: {} }));
    }
    if (allowed === false || allowed?.allowed === false) {
      metrics?.increment('sigil_ingress_rate_limited_total', 1, { scope: 'ingress' });
      metrics?.increment('sigil_ingress_requests_total', 1, { result: 'rate_limited' });
      response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '60' });
      return response.end(JSON.stringify({ code: 'RATE_LIMITED', message: 'Too many requests', details: {} }));
    }
    const bearerHeader = request.headers.authorization;
    const bearer = typeof bearerHeader === 'string' && bearerHeader.startsWith('Bearer ') ? bearerHeader.slice(7) : '';
    let tokenMatch = null;
    if (typeof tokenMatcher === 'function') {
      // The request goes along for the Cloudflare Access path (access-identity.mjs).
      try { tokenMatch = await tokenMatcher(bearer, request); } catch (error) {
        logger?.error?.({ event: 'reply_ingress_auth_failed', code: error?.code ?? null });
        response.writeHead(503, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ code: 'DATABASE_UNAVAILABLE', message: 'Rooms temporarily unavailable', details: {} }));
      }
      if (!tokenMatch || tokenMatch.kind === 'canary') {
        metrics?.increment('sigil_ingress_auth_failed_total');
        const window = Math.floor(new Date(current).getTime() / 10_000);
        if (authFailures.window !== window) { authFailures.window = window; authFailures.count = 0; }
        authFailures.count += 1;
        logger?.warn?.({ event: 'reply_ingress_auth_failed', count: authFailures.count });
        metrics?.increment('sigil_ingress_requests_total', 1, { result: 'auth_failed' });
        if (tokenMatch?.kind === 'canary') {
          try {
            await repository?.recordAuditEvent?.({
              eventType: 'ingress.canary_used',
              subjectId: tokenMatch.botId,
              objectType: 'floor_warden_reply_token',
              objectId: tokenMatch.tokenId,
              outcome: 'rejected',
              payload: { token_id: tokenMatch.tokenId, bot_id: tokenMatch.botId },
              now: current,
            });
          } catch (error) {
            logger?.error?.({ event: 'reply_ingress_canary_audit_failed', code: error?.code ?? null });
          }
        }
        request.resume();
        return unauthenticated(response);
      }
      if (!route.read && request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
        metrics?.increment('sigil_ingress_requests_total', 1, { result: 'invalid_content_type' });
        response.writeHead(415, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json', details: {} }));
      }
    }
    const readBody = (req, max = bodyMaxBytes) => new Promise((resolve, reject) => {
      const chunks = []; let size = 0;
      const timer = setTimeout(() => { req.destroy(); reject(Object.assign(new Error('Request timed out'), { code: 'REQUEST_TIMEOUT' })); }, requestTimeoutMs);
      req.on('data', (chunk) => {
        const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        size += b.length;
        if (size > max) { clearTimeout(timer); reject(Object.assign(new Error('Request body too large'), { code: 'REQUEST_TOO_LARGE' })); req.destroy(); return; }
        chunks.push(b);
      });
      req.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks, size).toString('utf8')); });
      req.on('error', (error) => { clearTimeout(timer); reject(error); });
    });
    try {
      if (route.read) request.resume();
      const rawBody = route.read ? '' : await readBody(request);
      let botAllowed;
      // boards.mjs charges board calls to its own per-endpoint limit.
      if (!route.board) try { botAllowed = await reserveBot({ request, bearer, match: tokenMatch, botId: tokenMatch?.botId, now: current, body: rawBody }); } catch (error) {
        logger?.error?.({ event: 'reply_ingress_bot_limit_failed', code: error?.code ?? null });
        response.writeHead(503, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ code: 'DATABASE_UNAVAILABLE', message: 'Rooms temporarily unavailable', details: {} }));
      }
      if (botAllowed === false || botAllowed?.allowed === false) {
        metrics?.increment('sigil_ingress_rate_limited_total', 1, { scope: 'bot' });
        metrics?.increment('sigil_ingress_requests_total', 1, { result: 'rate_limited' });
        response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '60' });
        return response.end(JSON.stringify({ code: 'RATE_LIMITED', message: 'Too many requests', details: {} }));
      }
      metrics?.increment('sigil_ingress_requests_total', 1, { result: 'accepted' });
      return await routeGate({ request, response, requestId: request.headers['x-sigil-request-id'] ?? 'ingress', ...route.params, parsedUrl: parsed, now: current, readBody: async () => rawBody, matched: tokenMatch });
    } catch (error) {
      logger?.error?.({ event: 'reply_ingress_failed', code: error?.code ?? null });
      if (!response.headersSent) { response.writeHead(503, { 'content-type': 'application/json' }); response.end(JSON.stringify({ code: 'DATABASE_UNAVAILABLE', message: 'Rooms temporarily unavailable', details: {} })); }
    }
  }, { logger }));
  server.keepAliveTimeout = requestTimeoutMs;
  server.requestTimeout = requestTimeoutMs;
  return {
    server,
    listen(port = 0) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(server.address()); });
      });
    },
  };
}
