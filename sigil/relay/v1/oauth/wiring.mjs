import { createGitHubProvider } from './providers/github.mjs';
import { createGoogleProvider } from './providers/google.mjs';
import { createFlowStore } from './flow-store.mjs';
import { createCookieAuthenticator } from './session-auth.mjs';
import { createOAuthRoutes, FORM_BODY_MAX_BYTES } from './oauth-routes.mjs';
import { createPublicListener } from './public-listener.mjs';
import { createVisitorKey } from './visitor-key.mjs';
import { createRequestLimiter, LIMITS_FOR_EVERYONE, LIMITS_PER_VISITOR } from './public-limits.mjs';
import { createRefusalLog } from './refusal-log.mjs';
import { handleRoomRoute } from '../room-routes.mjs';
import { handleContactsRoute } from '../contacts.mjs';
import { handleBoardRoute } from '../boards.mjs';
import { handleAdminRoute } from './admin-routes.mjs';
import { createBoardWakeDispatcher } from '../board-wakes.mjs';
import { lookupTrustedEntry } from '../trusted-endpoint.mjs';
import { createConnectorAuthorizeRoute } from '../connector-oauth.mjs';
import { createConnectorOAuthStore } from '../connector-oauth-store.mjs';
import { isExactLoopbackHost } from '../../../contracts/v1/loopback-host.mjs';

export function resolvePublicPort({ port, publicPort }) {
  return publicPort ?? (port ? port + 2 : 0);
}

// Rejects when the body exceeds maxBytes, at once if the client declares it.
export async function readBody(request, maxBytes = 1024 * 1024) {
  const chunks = []; let size = 0;
  let tooLarge = Number(request.headers?.['content-length']) > maxBytes;
  // Leaving a plain `for await` early destroys the socket, and the client would
  // see a reset instead of the 413.
  if (!tooLarge) for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += b.length;
    if (size > maxBytes) { tooLarge = true; break; }
    chunks.push(b);
  }
  if (tooLarge) {
    // Discard the rest, so the client finishes sending and reads the answer.
    // The listener's time limit on arriving requests bounds this.
    request.resume();
    throw Object.assign(new Error('Request body too large'), { code: 'REQUEST_TOO_LARGE' });
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

export const MOCK_OAUTH_ISSUER = 'https://mock-oauth.sigil.invalid';

export function validateOAuthConfig({ databaseUrl, publicOrigin, port, publicPort, roomKeyWrapKey, roomHumanIdentity, providers = [], oidcIssuerAllowlist = new Set() }) {
  let url;
  try { url = new URL(publicOrigin); } catch { url = null; }
  if (!url || url.protocol !== 'https:') throw new Error('sigil relay up: --public-origin must be an https: origin');
  if (url.origin !== publicOrigin) throw new Error(`sigil relay up: --public-origin must be a bare origin (no path or trailing slash), e.g. ${url.origin}`);
  if (!databaseUrl) throw new Error('sigil relay up: --public-origin requires --database-url (or SIGIL_DATABASE_URL); the cookie login needs Postgres');
  if (!port && publicPort === undefined) throw new Error('sigil relay up: --public-origin requires --port (or --public-port) so the public listener has a stable port');
  if (!port) throw new Error('sigil relay up: --public-origin requires a non-zero --port');
  if (!roomKeyWrapKey) throw new Error('sigil relay up: --public-origin requires --room-key-wrap-key');
  if (!roomHumanIdentity) throw new Error('sigil relay up: --public-origin requires --room-human-identity');
  assertProviderIssuersNotAllowlisted({ providers, oidcIssuerAllowlist });
}

// A provider issuer in the OIDC allowlist would let POST /v1/identities plant
// an unproven row for someone's subject, so startup refuses it.
export function assertProviderIssuersNotAllowlisted({ providers = [], oidcIssuerAllowlist = new Set() }) {
  const allowed = new Set(oidcIssuerAllowlist);
  for (const provider of providers) {
    const issuer = typeof provider === 'string' ? provider : provider.issuer;
    if (allowed.has(issuer)) throw new Error(`sigil relay up: OAuth provider issuer ${issuer} must not be in the OIDC issuer allowlist (remove it with "sigil oidc-issuer disable")`);
  }
}

function buildMockGitHubProvider(env) {
  // Test-only: fixed fake credentials (never real env secrets), distinct issuer,
  // and a loopback-only mock server.
  let base;
  try { base = new URL(env.SIGIL_MOCK_OAUTH_BASE_URL ?? ''); } catch { base = null; }
  if (!base || !['http:', 'https:'].includes(base.protocol) || !isExactLoopbackHost(base.hostname)) {
    throw new Error('sigil relay up: --enable-mock-oauth requires SIGIL_MOCK_OAUTH_BASE_URL to be a loopback http(s) URL (127.0.0.1, localhost, or [::1])');
  }
  const root = base.origin;
  return createGitHubProvider({
    clientId: 'mock-client', clientSecret: 'mock-secret', issuer: MOCK_OAUTH_ISSUER,
    endpoints: { authorize: `${root}/authorize`, tokenUrl: `${root}/token`, api: root },
  });
}

// The sign-in providers this relay offers, in the order the sign-in page shows
// them. A provider is on when both of its environment variables are set and
// off when neither is; one without the other is a configuration mistake and
// stops startup. At least one provider must be on. Client ids and secrets come
// only from the environment, never from flags or committed files.
export const OAUTH_PROVIDER_SPECS = [
  { name: 'google', idVar: 'GOOGLE_OAUTH_CLIENT_ID', secretVar: 'GOOGLE_OAUTH_CLIENT_SECRET', create: ({ clientId, clientSecret }) => createGoogleProvider({ clientId, clientSecret }) },
  { name: 'github', idVar: 'GITHUB_OAUTH_CLIENT_ID', secretVar: 'GITHUB_OAUTH_CLIENT_SECRET', create: ({ clientId, clientSecret }) => createGitHubProvider({ clientId, clientSecret }) },
];

export function buildOAuthProviders({ env = process.env, enableMockOAuth = false } = {}) {
  if (enableMockOAuth) return { github: buildMockGitHubProvider(env) };
  const providers = {};
  for (const spec of OAUTH_PROVIDER_SPECS) {
    const clientId = env[spec.idVar]; const clientSecret = env[spec.secretVar];
    if (!clientId && !clientSecret) continue;
    for (const name of [spec.idVar, spec.secretVar]) {
      if (!env[name]) throw new Error(`sigil relay up: ${name} is required when ${name === spec.idVar ? spec.secretVar : spec.idVar} is set (${spec.name} sign-in)`);
    }
    providers[spec.name] = spec.create({ clientId, clientSecret });
  }
  if (!Object.keys(providers).length) {
    const names = OAUTH_PROVIDER_SPECS.map((spec) => `${spec.idVar} and ${spec.secretVar}`).join(', or ');
    throw new Error(`sigil relay up: --public-origin needs at least one sign-in provider: set ${names}`);
  }
  return providers;
}

export function buildOAuthStack({ repository, publicOrigin, wrapKey, operatorHumanId, ticketStore, stream, roomRouteContext, env = process.env, enableMockOAuth = false, trustedProxy = null, metrics = null, logger = null, notifyConfig = null, providers = buildOAuthProviders({ env, enableMockOAuth }) }) {
  const limits = trustedProxy ? LIMITS_PER_VISITOR : LIMITS_FOR_EVERYONE;
  const refusals = createRefusalLog({ repository, metrics, logger });
  const flowStore = createFlowStore({ maxPerVisitor: limits.heldPerVisitor });
  // completeLoginImpl is deliberately not passed: it is a test-only seam.
  const authenticateCookie = createCookieAuthenticator({ repository });
  const routes = createOAuthRoutes({ repository, providers, flowStore, ticketStore, stream, publicOrigin, wrapKey, operatorHumanId, readBody, logger, authenticateCookie, limits, refusals });
  const handleConnectorAuthorizeRoute = repository?.pool
    ? createConnectorAuthorizeRoute({ store: createConnectorOAuthStore(repository), providers, publicOrigin, operatorHumanId, readBody, repository, logger })
    : null;
  const visitorKey = createVisitorKey({ trustedProxy, secret: wrapKey, logger });
  const limiter = limits.requests && createRequestLimiter(limits.requests);
  // False when this visitor has upgraded too often to be let in again.
  const admitStream = (request) => {
    if (!limiter) return true;
    const visitor = visitorKey(request);
    const refusedBy = limiter.refuse('stream', visitor);
    if (refusedBy) refusals.rateLimited(visitor, refusedBy);
    return !refusedBy;
  };
  const listener = createPublicListener({
    publicOrigin,
    authenticateCookie,
    handleOAuthPublicRoute: routes.handleOAuthPublicRoute,
    handleOAuthSessionRoute: routes.handleOAuthSessionRoute,
    handleRoomRoute,
    handleContactsRoute,
    handleBoardRoute: (context) => handleBoardRoute({ ...context, dispatchWake: createBoardWakeDispatcher(context), notifyConfig, via: 'browser' }),
    handleAdminRoute: (context) => handleAdminRoute({ ...context, operatorHumanId, readBody: (request) => readBody(request, FORM_BODY_MAX_BYTES) }),
    handleConnectorAuthorizeRoute,
    roomRouteContext: () => {
      const context = roomRouteContext();
      return {
        ...context,
        repository,
        now: context.now ?? new Date(),
        readBody,
        isAgent: async (principal) => (await lookupTrustedEntry(repository, context.registry, principal.endpoint_id))?.kind === 'agent',
      };
    },
    visitorKey,
    limiter,
    refusals,
    logger,
  });
  return { listener, providers, flowStore, refusals, admitStream };
}
