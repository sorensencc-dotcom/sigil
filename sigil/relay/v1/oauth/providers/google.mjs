import { outboundFetchOptions } from '../../outbound-fetch.mjs';
import { createJwksCache, verifyRealIdToken } from '../../oidc-client.mjs';
import { GOOGLE_ISSUER } from '../issuers.mjs';

export { GOOGLE_ISSUER };

// Google sign-in (OpenID Connect): authorization code with PKCE (S256) and a
// nonce, then the ID token from the token endpoint is verified against
// Google's published keys. The identity is keyed on the token's `sub`, never
// on the email address; `email_verified` must be true (verifyRealIdToken
// requires it) so an email pin can be checked.
const DEFAULT_ENDPOINTS = {
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  jwksUri: 'https://www.googleapis.com/oauth2/v3/certs',
};
// Google signs `iss` either with or without the scheme. Only this alias is accepted.
const ISSUER_ALIASES = { 'accounts.google.com': GOOGLE_ISSUER };
const providerError = (message) => Object.assign(new Error(message), { code: 'PROVIDER_ERROR' });

export function createGoogleProvider({ clientId, clientSecret, endpoints = DEFAULT_ENDPOINTS, fetchImpl = fetch, issuer = GOOGLE_ISSUER, issuerAliases = ISSUER_ALIASES, jwksCache = null, now = () => new Date() } = {}) {
  const keys = jwksCache ?? createJwksCache({ fetchImpl });
  return {
    name: 'google',
    label: 'Google',
    issuer,
    authorizeUrl({ state, nonce, codeChallenge, redirectUri }) {
      const url = new URL(endpoints.authorize);
      url.searchParams.set('client_id', clientId);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('scope', 'openid email profile');
      url.searchParams.set('state', state);
      url.searchParams.set('nonce', nonce);
      url.searchParams.set('code_challenge', codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
      // Let the person pick which Google account, rather than silently reusing one.
      url.searchParams.set('prompt', 'select_account');
      return url.toString();
    },
    async exchangeCode({ code, codeVerifier, redirectUri }) {
      const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, code_verifier: codeVerifier, redirect_uri: redirectUri, grant_type: 'authorization_code' });
      let response;
      try { response = await fetchImpl(endpoints.tokenUrl, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body, ...outboundFetchOptions() }); }
      catch { throw providerError('provider unreachable'); }
      if (!response.ok) throw providerError(`provider returned HTTP ${response.status}`);
      let json;
      try { json = await response.json(); } catch { throw providerError('provider returned invalid JSON'); }
      if (typeof json.id_token !== 'string' || !json.id_token) throw providerError('provider returned no ID token');
      return { idToken: json.id_token };
    },
    async resolveIdentity({ idToken, expectedNonce }) {
      // The nonce is required here: the flow store always mints one.
      if (typeof expectedNonce !== 'string' || !expectedNonce) throw providerError('no nonce for this sign-in');
      let claims;
      try {
        claims = await verifyRealIdToken(idToken, { issuer, clientId, jwksCache: keys, jwksUri: endpoints.jwksUri, now, expectedNonce, issuerAliases });
      } catch (error) {
        throw Object.assign(providerError(`ID token rejected: ${error?.message ?? 'invalid'}`), { cause: error });
      }
      return { issuer: claims.issuer, subject: claims.subject, email: claims.email, emailVerified: true, displayName: claims.name };
    },
  };
}
