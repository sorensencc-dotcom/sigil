// Cloudflare Access service tokens as a room bot's credential on the reply
// ingress. Some bot hosts (Muse) can send only one secret to a hostname, and the
// ingress hostname sits behind Access, so such a bot cannot also send a reply
// token. For a client ID listed in the config, the Access assertion Cloudflare
// adds (Cf-Access-Jwt-Assertion) is enough: the relay checks its RS256 signature
// against the team's published keys, its issuer, audience and expiry, and that it
// names a service token, then treats the call as that client's bot. From there
// it is the reply-token path: the same gates, per-bot limit and audit rows.
//
// Raw CF-Access-Client-Id / CF-Access-Client-Secret headers are never read. A
// process that reaches the loopback listener around Cloudflare can set any header,
// but it cannot sign an assertion. No log line carries the assertion.
import crypto from 'node:crypto';
import { createJwksCache } from './oidc-client.mjs';

export const ACCESS_ENV = Object.freeze({
  teamDomain: 'SIGIL_INGRESS_ACCESS_TEAM_DOMAIN',
  audience: 'SIGIL_INGRESS_ACCESS_AUD',
  bots: 'SIGIL_INGRESS_ACCESS_BOTS',
});
export const ACCESS_ASSERTION_HEADER = 'cf-access-jwt-assertion';
const MAX_ASSERTION_LENGTH = 8192;
// Only for iat: Cloudflare's clock may run a little ahead of this host. Expiry
// gets no grace.
const IAT_SKEW_SECONDS = 30;
const CLIENT_ID = /^[A-Za-z0-9._-]{1,128}$/;
const BOT_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const AUD = /^[A-Za-z0-9]{16,128}$/;

function configError(message) {
  return Object.assign(new Error(`sigil relay up: ${message}`), { code: 'INGRESS_ACCESS_CONFIG_INVALID' });
}

// All three variables, or none (the feature is off). Anything partial or
// malformed refuses startup rather than running with a looser check.
export function loadIngressAccessConfig(env = process.env) {
  const raw = Object.fromEntries(Object.entries(ACCESS_ENV).map(([key, name]) => [key, env[name]?.trim() || undefined]));
  const set = Object.values(raw).filter((value) => value !== undefined).length;
  if (set === 0) return null;
  if (set !== 3) throw configError(`${Object.values(ACCESS_ENV).join(', ')} must all be set, or none`);
  let team;
  try { team = new URL(raw.teamDomain); } catch { team = null; }
  if (!team || team.protocol !== 'https:' || team.origin !== raw.teamDomain || !team.hostname.endsWith('.cloudflareaccess.com')) {
    throw configError(`${ACCESS_ENV.teamDomain} must be a bare https://<team>.cloudflareaccess.com origin`);
  }
  if (!AUD.test(raw.audience)) throw configError(`${ACCESS_ENV.audience} must be the Access application's AUD tag`);
  const bots = new Map();
  for (const pair of raw.bots.split(',')) {
    const eq = pair.indexOf('=');
    const clientId = pair.slice(0, eq).trim();
    const botId = pair.slice(eq + 1).trim();
    if (eq <= 0 || !CLIENT_ID.test(clientId) || !BOT_ID.test(botId)) throw configError(`${ACCESS_ENV.bots} expects <access_client_id>=<bot_id>[,...]`);
    if (bots.has(clientId)) throw configError(`${ACCESS_ENV.bots} lists client ID ${clientId} twice`);
    bots.set(clientId, botId);
  }
  return { teamDomain: raw.teamDomain, audience: raw.audience, bots };
}

function decodeSegment(segment) {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    const value = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

// Resolves to { ok: true, clientId } or { ok: false, reason }. Throws only when
// the team's keys cannot be fetched, which the ingress answers with 503: an
// outage fails closed, but is not reported as a bad credential.
export function createAccessVerifier({ teamDomain, audience, jwksCache = createJwksCache({ missCooldownMs: 60_000 }), now = () => new Date() }) {
  const certsUrl = `${teamDomain}/cdn-cgi/access/certs`;
  return async function verify(assertion) {
    if (typeof assertion !== 'string' || !assertion) return { ok: false, reason: 'missing' };
    if (assertion.length > MAX_ASSERTION_LENGTH) return { ok: false, reason: 'malformed' };
    const segments = assertion.split('.');
    if (segments.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(segments[2])) return { ok: false, reason: 'malformed' };
    const header = decodeSegment(segments[0]);
    const payload = decodeSegment(segments[1]);
    if (!header || !payload) return { ok: false, reason: 'malformed' };
    // RS256 only, so neither "none" nor an HMAC alg keyed with a public key passes.
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid || header.crit !== undefined) return { ok: false, reason: 'alg' };
    const current = typeof now === 'function' ? now() : now;
    const jwk = await jwksCache.getKey(certsUrl, header.kid, current);
    if (!jwk) return { ok: false, reason: 'unknown_key' };
    if (jwk.kty !== 'RSA' || (jwk.alg !== undefined && jwk.alg !== 'RS256')) return { ok: false, reason: 'alg' };
    let valid = false;
    try {
      valid = crypto.verify('RSA-SHA256', Buffer.from(`${segments[0]}.${segments[1]}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(segments[2], 'base64url'));
    } catch { valid = false; }
    if (!valid) return { ok: false, reason: 'signature' };
    if (payload.iss !== teamDomain) return { ok: false, reason: 'issuer' };
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audiences.includes(audience)) return { ok: false, reason: 'audience' };
    const nowSeconds = Math.floor(current.getTime() / 1000);
    if (typeof payload.exp !== 'number' || nowSeconds >= payload.exp) return { ok: false, reason: 'expired' };
    if (typeof payload.iat === 'number' && payload.iat > nowSeconds + IAT_SKEW_SECONDS) return { ok: false, reason: 'not_yet_valid' };
    if (typeof payload.nbf === 'number' && payload.nbf > nowSeconds + IAT_SKEW_SECONDS) return { ok: false, reason: 'not_yet_valid' };
    if (payload.type !== 'app') return { ok: false, reason: 'type' };
    // A service token has an empty sub and its client ID as common_name. A
    // person's Access login has a sub and an email, and names no bot.
    if (payload.sub !== '' || typeof payload.common_name !== 'string' || !payload.common_name) return { ok: false, reason: 'not_service_token' };
    return { ok: true, clientId: payload.common_name };
  };
}

// The ingress matcher for a call with no Authorization header. A client ID
// that the config does not list is refused like a bad token.
export function createAccessMatcher({ verify, bots, logger = null }) {
  return async function matchAccess(assertion) {
    const verdict = await verify(assertion);
    const botId = verdict.ok ? bots.get(verdict.clientId) : undefined;
    if (!botId) {
      if (assertion) logger?.warn?.({ event: 'reply_ingress_access_refused', reason: verdict.ok ? 'unknown_client' : verdict.reason });
      return null;
    }
    return { kind: 'bot', botId, tokenId: null, via: 'access' };
  };
}

// Any Authorization header means the reply-token path and only that path: a
// bad, revoked or canary bearer never falls through to Access, even when
// Cloudflare also attached an assertion (it does for every caller it lets in).
export function createIngressMatcher({ replyToken, access = null }) {
  return async function match(bearer, request) {
    if (!access || !request?.headers || request.headers.authorization !== undefined) return replyToken(bearer);
    return access(request.headers[ACCESS_ASSERTION_HEADER]);
  };
}
