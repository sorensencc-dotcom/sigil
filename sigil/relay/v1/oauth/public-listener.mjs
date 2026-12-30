import http from 'node:http';
import crypto from 'node:crypto';
import { checkCookieCsrf } from './csrf.mjs';
import { matchBoardRoute } from '../boards.mjs';
import { matchAdminRoute } from './admin-routes.mjs';
import { parseCookies, SESSION_COOKIE } from './cookies.mjs';

export const json = (response, status, body) => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
};
export const notFound = (response) => json(response, 404, { code: 'NOT_FOUND', message: 'Not found', details: {} });
export const tooManyRequests = (response) => {
  response.setHeader('retry-after', '60');
  json(response, 429, { code: 'RATE_LIMITED', message: 'Too many requests', details: {} });
};

// How long a request may take to arrive. Attachments (5 MiB) keep Node's own
// default, so a slow connection can still upload one. Node looks for late
// requests only every checkMs; its default of 30 s would let a 10 s limit run
// to 40 s.
export const PUBLIC_TIMEOUTS = Object.freeze({ headersMs: 10_000, requestMs: 30_000, uploadMs: 300_000, keepAliveMs: 5_000, checkMs: 1_000 });

// Routes anyone can call without a session.
const OPEN_ROUTES = new Set(['oauth_public', 'oauth_start_get', 'connector_authorize']);
const UPLOAD_PATH = /^\/v1\/rooms\/[^/]+\/attachments$/;

// Node has one requestTimeout for the whole server, and uploads need the long
// one, so every request gets this shorter limit until it is lifted. It outlasts
// an early answer, because Node goes on reading the rest of the body, and it
// leaves a request that has fully arrived alone, however slow the answer is.
function limitArrival(request, response, limitMs) {
  const timer = setTimeout(() => {
    if (request.complete) return;
    if (response.headersSent) { request.destroy(); return; }
    response.setHeader('connection', 'close');
    json(response, 408, { code: 'REQUEST_TIMEOUT', message: 'The request took too long to arrive', details: {} });
  }, limitMs);
  timer.unref();
  const lift = () => clearTimeout(timer);
  request.once('close', lift);
  return lift;
}

// Returns the matched route name or null. Matches exact segments on the parsed path.
export function matchPublicRoute(method, rawUrl) {
  if (/%2f|%5c|\\/i.test(rawUrl.split('?')[0])) return null;
  let pathname;
  try { pathname = new URL(rawUrl, 'http://x').pathname; } catch { return null; }
  const segments = pathname.split('/').slice(1);
  if (segments.some((s, i) => s === '..' || s === '.' || (s === '' && i !== segments.length - 1))) return null;
  const [a, b, c, d, e] = segments;
  if (a !== 'v1') return null;
  if (b === 'auth' && c === 'oauth' && d && e === 'start' && segments.length === 5) return method === 'POST' ? 'oauth_public' : method === 'GET' ? 'oauth_start_get' : null;
  if (b === 'auth' && c === 'oauth' && d && e === 'callback' && segments.length === 5) return method === 'GET' ? 'oauth_public' : null;
  if (b === 'auth' && c === 'providers' && segments.length === 3) return method === 'GET' ? 'oauth_public' : null;
  // Passkey sign-in needs no session; it checks Origin itself, like start.
  if (b === 'auth' && c === 'passkey' && (d === 'options' || d === 'verify') && segments.length === 4) return method === 'POST' ? 'oauth_public' : null;
  // Adding a passkey is a cookie-session change, behind the cookie and CSRF checks.
  if (b === 'auth' && c === 'passkeys' && d === 'register' && segments.length === 4) return method === 'POST' ? 'oauth_session' : null;
  if (b === 'auth' && c === 'passkeys' && d === 'register' && e === 'options' && segments.length === 5) return method === 'POST' ? 'oauth_session' : null;
  if (b === 'auth' && c === 'me' && segments.length === 3) return method === 'GET' ? 'oauth_session' : null;
  if (b === 'auth' && c === 'identities' && segments.length === 3) return method === 'GET' ? 'oauth_session' : null;
  if (b === 'auth' && c === 'identities' && d === 'remove' && segments.length === 4) return method === 'POST' ? 'oauth_session' : null;
  if (b === 'auth' && c === 'logout' && segments.length === 3) return method === 'POST' ? 'oauth_session' : null;
  if (b === 'me' && c === 'contacts' && segments.length === 3) return method === 'GET' || method === 'POST' ? 'contacts' : null;
  if (b === 'me' && c === 'contacts' && d && segments.length === 4) return method === 'PUT' || method === 'DELETE' ? 'contacts' : null;
  if (b === 'connector-oauth' && c === 'authorize' && segments.length === 3) return method === 'GET' || method === 'POST' ? 'connector_authorize' : null;
  // Discarding an unsent upload is the one DELETE under rooms.
  if (b === 'rooms' && d === 'attachments' && e && segments.length === 5 && method === 'DELETE') return 'rooms';
  if (b === 'rooms') return method === 'GET' || method === 'POST' ? 'rooms' : null;
  if (b === 'boards') return matchBoardRoute(method, pathname) ? 'boards' : null;
  if (b === 'admin') return matchAdminRoute(method, pathname) ? 'admin' : null;
  if (b === 'mentions' && segments.length === 2) return method === 'GET' ? 'rooms' : null;
  // The requester's own join requests (#272): the list, and withdraw on one of them.
  if (b === 'join-requests' && segments.length === 2) return method === 'GET' ? 'rooms' : null;
  if (b === 'join-requests' && c && d === 'withdraw' && segments.length === 4) return method === 'POST' ? 'rooms' : null;
  return null;
}

// `visitorKey` and `limiter` tell visitors apart and limit each of them; they
// are left out when --trusted-proxy is off (see public-limits.mjs).
export function createPublicListener({ publicOrigin, authenticateCookie, handleOAuthPublicRoute, handleOAuthSessionRoute, handleRoomRoute, handleContactsRoute, handleBoardRoute = async () => false, handleAdminRoute = async () => false, handleConnectorAuthorizeRoute = null, roomRouteContext = () => ({}), visitorKey = () => null, limiter = null, refusals = null, timeouts = PUBLIC_TIMEOUTS, logger = null }) {
  return http.createServer({
    headersTimeout: timeouts.headersMs, requestTimeout: timeouts.uploadMs, keepAliveTimeout: timeouts.keepAliveMs, connectionsCheckingInterval: timeouts.checkMs,
  }, async (request, response) => {
    const liftArrivalLimit = limitArrival(request, response, timeouts.requestMs);
    // Defaults for every answer; a route that sets its own still wins.
    response.setHeader('cache-control', 'no-store');
    response.setHeader('x-content-type-options', 'nosniff');
    try {
      const route = matchPublicRoute(request.method, request.url);
      if (!route) return notFound(response);
      // Before the body is read and before any database work.
      const visitor = visitorKey(request);
      const refused = (limit) => {
        refusals?.rateLimited(visitor, limit);
        return tooManyRequests(response);
      };
      const refusedBy = limiter?.refuse(OPEN_ROUTES.has(route) ? 'open' : 'session', visitor);
      if (refusedBy) return refused(refusedBy);
      // Start is a form POST. A login gateway in front of the relay (Cloudflare
      // Access) replays it as a GET after its own sign-in, which lost the POST.
      // Send the browser back to the sign-in page so one more click works.
      if (route === 'oauth_start_get') {
        response.writeHead(303, { location: '/' });
        return response.end();
      }
      const parsedUrl = new URL(request.url, `http://${request.headers.host || '127.0.0.1'}`);
      if (route === 'oauth_public') {
        if (await handleOAuthPublicRoute({ request, response, parsedUrl, visitor })) return;
        return notFound(response);
      }
      // The connector consent page works with or without a session: with none
      // it offers sign-in. It checks its own form origin, since a plain HTML
      // form cannot send the x-sigil-csrf header.
      if (route === 'connector_authorize') {
        if (handleConnectorAuthorizeRoute && await handleConnectorAuthorizeRoute({ request, response, parsedUrl, principal: await authenticateCookie(request) })) return;
        return notFound(response);
      }
      // With no session cookie there is nothing to look up, so nothing to count.
      const lookup = parseCookies(request.headers.cookie)[SESSION_COOKIE] ? limiter?.startLookup(visitor) : null;
      if (lookup?.refusedBy) return refused(lookup.refusedBy);
      let found = null;
      let principal;
      try {
        principal = await authenticateCookie(request);
        found = Boolean(principal);
      } finally {
        lookup?.settle(found);
      }
      if (!principal) return json(response, 401, { code: 'UNAUTHENTICATED', message: 'Authentication required', details: {} });
      const fullBy = limiter?.admitSession();
      if (fullBy) return refused(fullBy);
      if (!checkCookieCsrf(request, publicOrigin)) return json(response, 403, { code: 'CSRF_REJECTED', message: 'Forbidden', details: {} });
      if (request.method === 'POST' && UPLOAD_PATH.test(parsedUrl.pathname)) liftArrivalLimit();
      const handler = route === 'oauth_session' ? handleOAuthSessionRoute : route === 'contacts' ? handleContactsRoute : route === 'boards' ? handleBoardRoute : route === 'admin' ? handleAdminRoute : handleRoomRoute;
      if (await handler({ request, response, parsedUrl, principal, visitor, requestId: crypto.randomUUID(), ...roomRouteContext() })) return;
      return notFound(response);
    } catch (error) {
      // The client left, or its time ran out: nobody is there to answer.
      if (request.destroyed && !request.complete) return;
      if (error?.code === 'REQUEST_TOO_LARGE' && !response.headersSent) return json(response, 413, { code: 'REQUEST_TOO_LARGE', message: 'Request body too large', details: {} });
      logger?.error?.({ event: 'public_listener.failed', error: error?.message });
      if (!response.headersSent) json(response, 500, { code: 'INTERNAL', message: 'Internal error', details: {} });
      else response.end();
    }
  });
}
