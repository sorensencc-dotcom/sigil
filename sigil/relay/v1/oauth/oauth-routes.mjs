import { newCookieSecret, hashCookie, parseCookies, setCookie, clearCookie, SESSION_COOKIE, FLOW_COOKIE } from './cookies.mjs';
import { checkStartOrigin } from './csrf.mjs';
import { completeLogin, SESSION_ABSOLUTE_MS } from './login-tx.mjs';
import { hashInviteToken } from './invites.mjs';
import { json, notFound, tooManyRequests } from './public-listener.mjs';
import { LIMITS_FOR_EVERYONE } from './public-limits.mjs';
import { notifyRoomHumans } from '../room-notify.mjs';
import { safeReturnTo } from '../connector-oauth.mjs';
import { REAUTH_WINDOW_MS, isFresh, listIdentities, linkIdentityTx, removeIdentityTx } from './identities.mjs';
import { PASSKEY_ISSUER, PUB_KEY_CRED_PARAMS, CHALLENGE_TTL_MS, createChallengeStore, userHandleFor, verifyAssertion, verifyRegistration } from './passkeys.mjs';
import { listPasskeyIds, loadPasskey, passkeyLoginTx, registerPasskeyTx } from './passkey-store.mjs';

const PASSKEY_COOKIE = '__Host-sigil_passkey';
const passkeyLabel = (value) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 60) : null);

// The most a sign-in or form request may send.
export const FORM_BODY_MAX_BYTES = 16 * 1024;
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
export function createOAuthRoutes({ repository, providers, flowStore, ticketStore, stream, publicOrigin, wrapKey, operatorHumanId, now = () => new Date(), readBody, logger = null, completeLoginImpl = completeLogin, authenticateCookie = async () => null, limits = LIMITS_FOR_EVERYONE, refusals = null, passkeyChallenges = createChallengeStore({ now: () => now().getTime(), maxPerVisitor: limits.heldPerVisitor }) }) {
  // Passkeys are bound to the rooms hostname: rpId is the public origin's host.
  const rpId = new URL(publicOrigin).hostname;
  const redirectUri = (name) => `${publicOrigin}/v1/auth/oauth/${name}/callback`;
  const quota = async (scopeKind, scopeId, limit = limits.shared[scopeKind]) => {
    const ms = now().getTime();
    const windowStart = new Date(Math.floor(ms / 60_000) * 60_000).toISOString();
    const result = await repository.reserveRateLimit(scopeKind, scopeId, windowStart, limit);
    return result?.allowed !== false;
  };
  // This visitor's own part of a quota, where there is one. Always taken before
  // the shared part, so a refused visitor uses up nothing others need.
  const visitorQuota = async (scopeKind, visitor) => !limits.perVisitor[scopeKind] || quota(scopeKind, visitor, limits.perVisitor[scopeKind]);
  const rateLimited = (response, visitor, limit) => { refusals?.rateLimited(visitor, limit); return tooManyRequests(response); };
  const busy = (response, visitor) => { refusals?.flowCap(visitor); return json(response, 503, { code: 'BUSY' }); };
  const signInFailed = (response, visitor, method, outcome, headers) => { refusals?.signIn(visitor, method, outcome); return loginError(response, outcome, headers); };
  // The start form carries an optional invite token and an optional return_to
  // (the connector consent page, so sign-in lands back on it).
  const readStartForm = async (request) => {
    const raw = await readBody(request, FORM_BODY_MAX_BYTES);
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

  // Every way of starting a sign-in is admitted here. First what belongs to the
  // visitor (their quota, room in `store` for one more), then what is shared
  // (the invite's quota, everyone's quota). `take` puts the entry in the store.
  // Returns what `take` returns, or null once it has answered with a refusal.
  async function admitStart(response, visitor, store, take, { invite = null } = {}) {
    // The operator's own invite must work even when the start quotas are used up.
    const isSelf = Boolean(invite?.target_human_id) && invite.target_human_id === operatorHumanId;
    const refuse = (limit) => { rateLimited(response, visitor, limit); return null; };
    if (!isSelf && !(await visitorQuota('oauth_start', visitor))) return refuse('oauth_start_visitor');
    if (!store.hasRoomFor(visitor)) { busy(response, visitor); return null; }
    if (invite && !(await quota('invite', invite.invite_id))) return refuse('invite');
    if (!isSelf && !(await quota('oauth_start', 'global'))) return refuse('oauth_start');
    try { return take(); }
    catch (error) { if (error.code === 'FLOW_CAP') { busy(response, visitor); return null; } throw error; }
  }

  async function start(request, response, providerName, visitor) {
    const provider = Object.hasOwn(providers, providerName) ? providers[providerName] : null;
    if (!provider) return notFound(response);
    if (!repository?.withTransaction) return json(response, 501, { code: 'NOT_IMPLEMENTED' });
    if (!checkStartOrigin(request, publicOrigin)) return json(response, 403, { code: 'CSRF_REJECTED' });
    const { token, returnTo, link } = await readStartForm(request);
    if (link) return startLink(request, response, providerName, provider, visitor);
    let invite = null;
    if (token) {
      if (!(await visitorQuota('invite', visitor))) return rateLimited(response, visitor, 'invite_visitor');
      invite = await peekInvite(token);
      if (!invite) return signInFailed(response, visitor, providerName, 'invite_expired');
    }
    const started = await admitStart(response, visitor, flowStore, () => flowStore.start({ provider: providerName, inviteId: token, returnTo, visitor }), { invite });
    if (!started) return undefined;
    const { cookieValue, flow } = started;
    return redirect(response, provider.authorizeUrl({ state: flow.state, nonce: flow.nonce, codeChallenge: flow.codeChallenge, redirectUri: redirectUri(providerName) }),
      { 'set-cookie': setCookie(FLOW_COOKIE, cookieValue, { maxAge: 600 }) });
  }

  // Adding a sign-in: needs a signed-in, freshly authenticated session. The
  // flow carries that session, so the callback attaches the new identity to
  // it rather than logging anyone in.
  async function startLink(request, response, providerName, provider, visitor) {
    const principal = await authenticateCookie(request);
    if (!principal) return settingsResult(response, 'signed_out');
    const details = await sessionDetails(principal.session_id);
    if (!details || !isFresh(details.issued_at, now())) return settingsResult(response, 'reauth_required');
    const link = { humanId: principal.human_id, endpointId: principal.endpoint_id, sessionId: principal.session_id };
    const started = await admitStart(response, visitor, flowStore, () => flowStore.start({ provider: providerName, link, visitor }));
    if (!started) return undefined;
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

  // null when the body is not JSON. A body over the limit still throws.
  const readJson = async (request, max) => {
    const raw = await readBody(request, max);
    try { return JSON.parse(raw || '{}') ?? {}; } catch { return null; }
  };

  // Passkey sign-in, step 1: a challenge for any passkey on this site (the
  // browser offers the person's own). Same Origin check as an OAuth start.
  async function passkeyOptions(request, response, visitor) {
    if (!repository?.withTransaction) return json(response, 501, { code: 'NOT_IMPLEMENTED' });
    if (!checkStartOrigin(request, publicOrigin)) return json(response, 403, { code: 'CSRF_REJECTED' });
    const { value, hash } = newCookieSecret();
    const challenge = await admitStart(response, visitor, passkeyChallenges, () => passkeyChallenges.issue(`login:${hash}`, visitor));
    if (!challenge) return undefined;
    response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'set-cookie': setCookie(PASSKEY_COOKIE, value, { maxAge: CHALLENGE_TTL_MS / 1000 }) });
    return response.end(JSON.stringify({ publicKey: { challenge, rpId, timeout: CHALLENGE_TTL_MS, userVerification: 'required', allowCredentials: [] } }));
  }

  // Passkey sign-in, step 2: check the assertion, then open a session as an
  // OAuth callback would. Every refusal looks the same to the browser.
  async function passkeyVerify(request, response, visitor) {
    if (!repository?.withTransaction) return json(response, 501, { code: 'NOT_IMPLEMENTED' });
    if (!checkStartOrigin(request, publicOrigin)) return json(response, 403, { code: 'CSRF_REJECTED' });
    const cookies = parseCookies(request.headers.cookie);
    const clear = clearCookie(PASSKEY_COOKIE);
    const deny = () => { refusals?.signIn(visitor, 'passkey', 'denied'); response.writeHead(401, { 'content-type': 'application/json', 'set-cookie': clear }); response.end(JSON.stringify({ code: 'PASSKEY_DENIED', message: 'That passkey could not sign you in.' })); };
    const challenge = cookies[PASSKEY_COOKIE] ? passkeyChallenges.take(`login:${hashCookie(cookies[PASSKEY_COOKIE])}`) : null;
    if (!challenge) { refusals?.signIn(visitor, 'passkey', 'expired'); response.writeHead(400, { 'content-type': 'application/json', 'set-cookie': clear }); return response.end(JSON.stringify({ code: 'PASSKEY_EXPIRED', message: 'The sign-in took too long. Try again.' })); }
    const credential = await readJson(request, FORM_BODY_MAX_BYTES);
    if (!credential || typeof credential.id !== 'string' || !credential.id || credential.id.length > 1400) return deny();
    if (!(await quota('oauth_provider_subject', `${PASSKEY_ISSUER}|${credential.id}`))) return rateLimited(response, visitor, 'provider_subject');
    const stored = await loadPasskey(repository.pool, credential.id);
    if (!stored) return deny();
    let verified;
    try { verified = verifyAssertion({ credential, challenge, origin: publicOrigin, rpId, stored }); }
    catch (error) { logger?.warn?.({ event: 'passkey.assertion_rejected', reason: error?.message }); return deny(); }
    const session = newCookieSecret();
    const result = await repository.withTransaction((client) => passkeyLoginTx(client, {
      repository, credentialId: stored.credential_id, signCount: verified.signCount, previousSignCount: Number(stored.sign_count), sessionId: session.hash, now: now(),
    }));
    if (result.outcome !== 'login') return deny();
    refusals?.signIn(visitor, 'passkey', 'login');
    const presented = cookies[SESSION_COOKIE];
    if (presented) await revokeSession(hashCookie(presented));
    response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'set-cookie': [clear, setCookie(SESSION_COOKIE, session.value, { maxAge: SESSION_ABSOLUTE_MS / 1000 })] });
    return response.end(JSON.stringify({ ok: true }));
  }

  async function callback(request, response, providerName, parsedUrl, visitor) {
    const cookies = parseCookies(request.headers.cookie);
    const flow = flowStore.take(cookies[FLOW_COOKIE]);
    const clearFlow = { 'set-cookie': clearCookie(FLOW_COOKIE) };
    // No valid flow: unattributable, so no audit row.
    if (!flow || flow.provider !== providerName || parsedUrl.searchParams.get('state') !== flow.state) return signInFailed(response, visitor, flow?.provider ?? 'unknown', 'denied', clearFlow);
    if (parsedUrl.searchParams.get('error')) return flow.link ? settingsResult(response, 'cancelled', clearFlow) : signInFailed(response, visitor, flow.provider, 'denied', clearFlow);
    const provider = providers[flow.provider];
    // flow.inviteId holds the raw invite token (Ruling R10); completeLogin hashes it.
    const inviteToken = flow.inviteId ?? null;
    const inviteRow = inviteToken ? await peekInvite(inviteToken) : null;
    if (inviteRow && !(await quota('invite', inviteRow.invite_id))) return rateLimited(response, visitor, 'invite');
    let identity;
    try {
      // GitHub returns an access token, Google an ID token; each provider reads its own.
      const tokens = await provider.exchangeCode({ code: parsedUrl.searchParams.get('code') ?? '', codeVerifier: flow.pkceVerifier, redirectUri: redirectUri(flow.provider) });
      identity = await provider.resolveIdentity({ ...tokens, expectedNonce: flow.nonce });
    } catch (error) {
      logger?.warn?.({ event: 'oauth.provider_failed', flow_id: flow.flow_id, code: error?.code });
      return flow.link ? settingsResult(response, 'provider_error', clearFlow) : signInFailed(response, visitor, flow.provider, 'provider_error', clearFlow);
    }
    if (!(await quota('oauth_provider_subject', `${identity.issuer}|${identity.subject}`))) return rateLimited(response, visitor, 'provider_subject');
    if (flow.link) return linkCallback(request, response, flow, identity, cookies, clearFlow);
    const session = newCookieSecret();
    const result = await completeLoginImpl({ repository, identity, inviteToken, flowId: flow.flow_id, sessionId: session.hash, wrapKey, authenticationMethod: `oauth_${flow.provider}`, provider: flow.provider, now: now() });
    if (result.outcome !== 'login') return signInFailed(response, visitor, flow.provider, result.outcome, clearFlow);
    refusals?.signIn(visitor, flow.provider, 'login');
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
    async handleOAuthPublicRoute({ request, response, parsedUrl, visitor = null }) {
      // The sign-in page asks which providers are on. Names and labels only:
      // nothing about client ids or whether anyone is linked.
      if (parsedUrl.pathname === '/v1/auth/providers') {
        if (request.method !== 'GET') return false;
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        response.end(JSON.stringify({ providers: Object.entries(providers).map(([name, provider]) => ({ name, label: provider.label ?? name })), passkeys: true }));
        return true;
      }
      if (parsedUrl.pathname === '/v1/auth/passkey/options' && request.method === 'POST') { await passkeyOptions(request, response, visitor); return true; }
      if (parsedUrl.pathname === '/v1/auth/passkey/verify' && request.method === 'POST') { await passkeyVerify(request, response, visitor); return true; }
      const [, , , , providerName, action] = parsedUrl.pathname.split('/');
      if (action === 'start') { await start(request, response, providerName, visitor); return true; }
      if (action === 'callback') { await callback(request, response, providerName, parsedUrl, visitor); return true; }
      return false;
    },
    async handleOAuthSessionRoute({ request, response, parsedUrl, principal, visitor = null }) {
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
            const isPasskey = row.issuer === PASSKEY_ISSUER;
            const name = isPasskey ? 'passkey' : providerName(row.issuer);
            const label = isPasskey ? (row.passkey_label ? `Passkey (${row.passkey_label})` : 'Passkey') : name ? (providers[name].label ?? name) : row.issuer;
            return {
              issuer: row.issuer, subject: row.subject, provider: name, label,
              added_at: new Date(row.created_at).toISOString(),
              current: Boolean(details && details.identity_issuer === row.issuer && details.identity_subject === row.subject),
            };
          }),
          providers: Object.entries(providers).map(([name, provider]) => ({ name, label: provider.label ?? name })),
          passkeys: true,
          // Adding or removing works until this time; after it, sign in again.
          reauth_until: issuedAt && isFresh(issuedAt, now()) ? new Date(issuedAt.getTime() + REAUTH_WINDOW_MS).toISOString() : null,
        });
        return true;
      }
      // Adding a passkey: options, then the browser's answer. Both need a
      // sign-in in the last 5 minutes, like any other change to sign-ins.
      if (parsedUrl.pathname === '/v1/auth/passkeys/register/options' && request.method === 'POST') {
        const details = await sessionDetails(principal.session_id);
        if (!details || !isFresh(details.issued_at, now())) { json(response, 403, { code: 'REAUTH_REQUIRED', message: 'Sign in again to add a passkey' }); return true; }
        let challenge;
        try { challenge = passkeyChallenges.issue(`register:${principal.session_id}`, visitor); }
        catch (error) { if (error.code === 'FLOW_CAP') { busy(response, visitor); return true; } throw error; }
        const existing = await listPasskeyIds(repository.pool, { humanId: principal.human_id });
        const name = principal.display_name || principal.human_id;
        json(response, 200, { publicKey: {
          challenge, rp: { id: rpId, name: 'Sigil rooms' },
          user: { id: userHandleFor(principal.human_id), name, displayName: name },
          pubKeyCredParams: PUB_KEY_CRED_PARAMS, timeout: CHALLENGE_TTL_MS, attestation: 'none',
          authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
          excludeCredentials: existing.map((id) => ({ type: 'public-key', id })),
        } });
        return true;
      }
      if (parsedUrl.pathname === '/v1/auth/passkeys/register' && request.method === 'POST') {
        const details = await sessionDetails(principal.session_id);
        if (!details || !isFresh(details.issued_at, now())) { json(response, 403, { code: 'REAUTH_REQUIRED', message: 'Sign in again to add a passkey' }); return true; }
        const challenge = passkeyChallenges.take(`register:${principal.session_id}`);
        if (!challenge) { json(response, 400, { code: 'PASSKEY_EXPIRED', message: 'Adding the passkey took too long. Try again.' }); return true; }
        const body = await readJson(request, FORM_BODY_MAX_BYTES);
        let registered;
        try { registered = verifyRegistration({ credential: body?.credential, challenge, origin: publicOrigin, rpId }); }
        catch (error) {
          logger?.warn?.({ event: 'passkey.registration_rejected', reason: error?.message });
          json(response, 400, { code: 'PASSKEY_INVALID', message: 'Your device\'s answer could not be checked. Try again.' });
          return true;
        }
        const result = await repository.withTransaction((client) => registerPasskeyTx(client, {
          humanId: principal.human_id, endpointId: principal.endpoint_id, credentialId: registered.credentialId, spki: registered.spki,
          algorithm: registered.algorithm, signCount: registered.signCount, label: passkeyLabel(body?.label), now: now(),
        }));
        if (result.outcome === 'registered') { json(response, 200, { registered: true }); return true; }
        const [status, message] = {
          already_registered: [409, 'That passkey is already added.'],
          limit: [409, 'You already have 10 passkeys. Remove one first.'],
          denied: [403, 'This account cannot add a passkey right now.'],
        }[result.outcome];
        json(response, status, { code: result.outcome.toUpperCase(), message });
        return true;
      }
      if (parsedUrl.pathname === '/v1/auth/identities/remove' && request.method === 'POST') {
        const body = await readJson(request, 4096);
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
