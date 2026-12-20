import { newCookieSecret, hashCookie, parseCookies, setCookie, clearCookie, SESSION_COOKIE, FLOW_COOKIE } from './cookies.mjs';
import { checkStartOrigin } from './csrf.mjs';
import { completeLogin, SESSION_ABSOLUTE_MS } from './login-tx.mjs';
import { hashInviteToken } from './invites.mjs';
import { json, notFound } from './public-listener.mjs';
import { notifyRoomHumans } from '../room-notify.mjs';
import { safeReturnTo } from '../connector-oauth.mjs';
import { REAUTH_WINDOW_MS, isFresh, listIdentities, linkIdentityTx, removeIdentityTx } from './identities.mjs';

const LIMITS = { invite: 10, oauth_provider_subject: 10, oauth_start: 60 };
const redirect = (response, location, headers = {}) => { response.writeHead(302, { location, ...headers }); response.end(); };
const loginError = (response, code, headers) => redirect(response, `/login?error=${code}`, headers);
// Where a Connected accounts round trip lands, with its outcome.
const SETTINGS_PATH = '/settings';
const settingsResult = (response, code, headers) => redirect(response, `${SETTINGS_PATH}?accounts=${code}`, headers);
// A sign-in may return to the connector consent page, or to Settings (the
// fresh sign-in Connected accounts asks for). Nothing else.
const localReturnTo = (value, publicOrigin) => (value === SETTINGS_PATH ? SETTINGS_PATH : safeReturnTo(value, publicOrigin));

// `completeLoginImpl` exists so unit tests can stub the linking transaction;
// production callers leave it unset.
export function createOAuthRoutes({ repository, providers, flowStore, ticketStore, stream, publicOrigin, wrapKey, operatorHumanId, now = () => new Date(), readBody, logger = null, completeLoginImpl = completeLogin, authenticateCookie = async () => null }) {
  const redirectUri = (name) => `${publicOrigin}/v1/auth/oauth/${name}/callback`;
  const quota = async (scopeKind, scopeId) => {
    const ms = now().getTime();
    const windowStart = new Date(Math.floor(ms / 60_000) * 60_000).toISOString();
    const result = await repository.reserveRateLimit(scopeKind, scopeId, windowStart, LIMITS[scopeKind]);
    return result?.allowed !== false;
  };
  // The start form carries an optional invite token and an optional return_to
  // (the connector consent page, so sign-in lands back on it).
  const readStartForm = async (request) => {
    const raw = await readBody(request, 8192);
    const type = request.headers['content-type'] ?? '';
    let fields = {};
    if (type.includes('application/json')) { try { fields = JSON.parse(raw) ?? {}; } catch { fields = {}; } }
    else fields = Object.fromEntries(new URLSearchParams(raw));
    return {
      token: typeof fields.invite === 'string' && fields.invite ? fields.invite : null,
      returnTo: localReturnTo(fields.return_to, publicOrigin),
      link: fields.intent === 'link',
    };
  };
  const peekInvite = async (token) => {
    const { rows } = await repository.pool.query(
      `SELECT invite_id, target_human_id FROM room_invites WHERE token_hash = $1 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > $2`,
      [hashInviteToken(token), now().toISOString()]);
    return rows[0] ?? null;
  };
  const sessionDetails = async (sessionId) => (await repository.pool.query(
    `SELECT human_id, endpoint_id, issued_at, identity_issuer, identity_subject, revoked_at, expires_at FROM human_sessions WHERE session_id = $1`, [sessionId])).rows[0] ?? null;
  const providerName = (issuer) => Object.entries(providers).find(([, p]) => p.issuer === issuer)?.[0] ?? null;
  const revokeSession = (sessionId) => repository.pool.query(
    `UPDATE human_sessions SET revoked_at = $2 WHERE session_id = $1 AND revoked_at IS NULL`, [sessionId, now().toISOString()]);

  async function start(request, response, providerName) {
    const provider = providers[providerName];
    if (!provider) return notFound(response);
    if (!repository?.withTransaction) return json(response, 501, { code: 'NOT_IMPLEMENTED' });
    if (!checkStartOrigin(request, publicOrigin)) return json(response, 403, { code: 'CSRF_REJECTED' });
    const { token, returnTo, link } = await readStartForm(request);
    if (link) return startLink(request, response, providerName, provider);
    let invite = null;
    if (token) {
      invite = await peekInvite(token);
      if (!invite) return loginError(response, 'invite_expired');
      if (!(await quota('invite', invite.invite_id))) return json(response, 429, { code: 'RATE_LIMITED' });
    }
    const isSelf = invite?.target_human_id && invite.target_human_id === operatorHumanId;
    if (!isSelf && !(await quota('oauth_start', 'global'))) return json(response, 429, { code: 'RATE_LIMITED' });
    let started;
    try { started = flowStore.start({ provider: providerName, inviteId: token, returnTo }); }
    catch (error) { if (error.code === 'FLOW_CAP') return json(response, 503, { code: 'BUSY' }); throw error; }
    const { cookieValue, flow } = started;
    return redirect(response, provider.authorizeUrl({ state: flow.state, nonce: flow.nonce, codeChallenge: flow.codeChallenge, redirectUri: redirectUri(providerName) }),
      { 'set-cookie': setCookie(FLOW_COOKIE, cookieValue, { maxAge: 600 }) });
  }

  // Adding a sign-in: needs a signed-in, freshly authenticated session. The
  // flow carries that session, so the callback attaches the new identity to
  // it rather than logging anyone in.
  async function startLink(request, response, providerName, provider) {
    const principal = await authenticateCookie(request);
    if (!principal) return settingsResult(response, 'signed_out');
    const details = await sessionDetails(principal.session_id);
    if (!details || !isFresh(details.issued_at, now())) return settingsResult(response, 'reauth_required');
    if (!(await quota('oauth_start', 'global'))) return json(response, 429, { code: 'RATE_LIMITED' });
    let started;
    try { started = flowStore.start({ provider: providerName, link: { humanId: principal.human_id, endpointId: principal.endpoint_id, sessionId: principal.session_id } }); }
    catch (error) { if (error.code === 'FLOW_CAP') return json(response, 503, { code: 'BUSY' }); throw error; }
    const { cookieValue, flow } = started;
    return redirect(response, provider.authorizeUrl({ state: flow.state, nonce: flow.nonce, codeChallenge: flow.codeChallenge, redirectUri: redirectUri(providerName) }),
      { 'set-cookie': setCookie(FLOW_COOKIE, cookieValue, { maxAge: 600 }) });
  }

  async function linkCallback(request, response, flow, identity, cookies, clearFlow) {
    // The browser finishing the flow must still hold the session that started it.
    const presented = cookies[SESSION_COOKIE];
    const principal = presented ? await authenticateCookie(request) : null;
    if (!principal || principal.session_id !== flow.link.sessionId || principal.human_id !== flow.link.humanId) return settingsResult(response, 'signed_out', clearFlow);
    const result = await repository.withTransaction((client) => linkIdentityTx(client, { identity, humanId: flow.link.humanId, endpointId: flow.link.endpointId, repository, now: now() }));
    return settingsResult(response, result.outcome, clearFlow);
  }

  async function callback(request, response, providerName, parsedUrl) {
    const cookies = parseCookies(request.headers.cookie);
    const flow = flowStore.take(cookies[FLOW_COOKIE]);
    const clearFlow = { 'set-cookie': clearCookie(FLOW_COOKIE) };
    // No valid flow: unattributable, so no audit row.
    if (!flow || flow.provider !== providerName || parsedUrl.searchParams.get('state') !== flow.state) return loginError(response, 'denied', clearFlow);
    if (parsedUrl.searchParams.get('error')) return flow.link ? settingsResult(response, 'cancelled', clearFlow) : loginError(response, 'denied', clearFlow);
    const provider = providers[flow.provider];
    // flow.inviteId holds the raw invite token (Ruling R10); completeLogin hashes it.
    const inviteToken = flow.inviteId ?? null;
    const inviteRow = inviteToken ? await peekInvite(inviteToken) : null;
    if (inviteRow && !(await quota('invite', inviteRow.invite_id))) return json(response, 429, { code: 'RATE_LIMITED' });
    let identity;
    try {
      // GitHub returns an access token, Google an ID token; each provider reads its own.
      const tokens = await provider.exchangeCode({ code: parsedUrl.searchParams.get('code') ?? '', codeVerifier: flow.pkceVerifier, redirectUri: redirectUri(flow.provider) });
      identity = await provider.resolveIdentity({ ...tokens, expectedNonce: flow.nonce });
    } catch (error) {
      logger?.warn?.({ event: 'oauth.provider_failed', flow_id: flow.flow_id, code: error?.code });
      return flow.link ? settingsResult(response, 'provider_error', clearFlow) : loginError(response, 'provider_error', clearFlow);
    }
    if (!(await quota('oauth_provider_subject', `${identity.issuer}|${identity.subject}`))) return json(response, 429, { code: 'RATE_LIMITED' });
    if (flow.link) return linkCallback(request, response, flow, identity, cookies, clearFlow);
    const session = newCookieSecret();
    const result = await completeLoginImpl({ repository, identity, inviteToken, flowId: flow.flow_id, sessionId: session.hash, wrapKey, authenticationMethod: `oauth_${flow.provider}`, provider: flow.provider, now: now() });
    if (result.outcome !== 'login') return loginError(response, result.outcome, clearFlow);
    // A queued join request (#272) refreshes the room's manager panels; best effort, after commit.
    for (const { room_id: roomId } of result.join_requests ?? []) {
      try {
        await repository.withTransaction((client) => notifyRoomHumans({ repository, stream, client, roomId, changed: 'join_requests', logger: logger ?? console }));
      } catch (error) {
        logger?.error?.('join request notify failed', error);
      }
    }
    const presented = cookies[SESSION_COOKIE];
    if (presented) await revokeSession(hashCookie(presented));
    response.writeHead(302, { location: flow.returnTo ?? '/', 'set-cookie': [clearCookie(FLOW_COOKIE), setCookie(SESSION_COOKIE, session.value, { maxAge: SESSION_ABSOLUTE_MS / 1000 })] });
    return response.end();
  }

  return {
    async handleOAuthPublicRoute({ request, response, parsedUrl }) {
      // The sign-in page asks which providers are on. Names and labels only:
      // nothing about client ids or whether anyone is linked.
      if (parsedUrl.pathname === '/v1/auth/providers') {
        if (request.method !== 'GET') return false;
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        response.end(JSON.stringify({ providers: Object.entries(providers).map(([name, provider]) => ({ name, label: provider.label ?? name })) }));
        return true;
      }
      const [, , , , providerName, action] = parsedUrl.pathname.split('/');
      if (action === 'start') { await start(request, response, providerName); return true; }
      if (action === 'callback') { await callback(request, response, providerName, parsedUrl); return true; }
      return false;
    },
    async handleOAuthSessionRoute({ request, response, parsedUrl, principal }) {
      if (parsedUrl.pathname === '/v1/auth/me') {
        json(response, 200, { human_id: principal.human_id, endpoint_id: principal.endpoint_id, display_name: principal.display_name, is_operator: principal.human_id === operatorHumanId });
        return true;
      }
      if (parsedUrl.pathname === '/v1/auth/identities' && request.method === 'GET') {
        const details = await sessionDetails(principal.session_id);
        const rows = await listIdentities(repository.pool, { humanId: principal.human_id });
        const issuedAt = details ? new Date(details.issued_at) : null;
        json(response, 200, {
          identities: rows.map((row) => {
            const name = providerName(row.issuer);
            return {
              issuer: row.issuer, subject: row.subject, provider: name, label: name ? (providers[name].label ?? name) : row.issuer,
              added_at: new Date(row.created_at).toISOString(),
              current: Boolean(details && details.identity_issuer === row.issuer && details.identity_subject === row.subject),
            };
          }),
          providers: Object.entries(providers).map(([name, provider]) => ({ name, label: provider.label ?? name })),
          // Adding or removing works until this time; after it, sign in again.
          reauth_until: issuedAt && isFresh(issuedAt, now()) ? new Date(issuedAt.getTime() + REAUTH_WINDOW_MS).toISOString() : null,
        });
        return true;
      }
      if (parsedUrl.pathname === '/v1/auth/identities/remove' && request.method === 'POST') {
        let body;
        try { body = JSON.parse(await readBody(request, 4096) || '{}'); } catch { body = null; }
        if (!body || typeof body.issuer !== 'string' || typeof body.subject !== 'string' || !body.issuer || !body.subject) {
          json(response, 400, { code: 'INVALID_REQUEST', message: 'issuer and subject are required' });
          return true;
        }
        const details = await sessionDetails(principal.session_id);
        if (!details || !isFresh(details.issued_at, now())) { json(response, 403, { code: 'REAUTH_REQUIRED', message: 'Sign in again to change your sign-in methods' }); return true; }
        const result = await repository.withTransaction((client) => removeIdentityTx(client, {
          humanId: principal.human_id, issuer: body.issuer, subject: body.subject,
          current: { issuer: details.identity_issuer, subject: details.identity_subject }, now: now(),
        }));
        if (result.outcome === 'removed') { json(response, 200, { removed: true }); return true; }
        const status = result.outcome === 'not_found' ? 404 : 409;
        const message = {
          not_found: 'That sign-in is not on your account',
          current_sign_in: 'You are signed in with this one. Sign in with another method first, then remove it.',
          last_sign_in: 'This is your only sign-in method. Add another before removing it.',
        }[result.outcome];
        json(response, status, { code: result.outcome.toUpperCase(), message });
        return true;
      }
      if (parsedUrl.pathname === '/v1/auth/logout') {
        await revokeSession(principal.session_id);
        stream?.closeSession(principal.session_id);
        ticketStore?.revokeSession(principal.session_id);
        await repository.recordAuditEvent?.({ eventType: 'human_session.revoked', subjectId: principal.session_id, actorHumanId: principal.human_id, endpointId: principal.endpoint_id, outcome: 'success', now: now() });
        response.writeHead(204, { 'set-cookie': clearCookie(SESSION_COOKIE) });
        response.end();
        return true;
      }
      return false;
    },
  };
}
