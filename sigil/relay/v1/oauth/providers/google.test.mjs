import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createGoogleProvider, GOOGLE_ISSUER } from './google.mjs';

const CLIENT_ID = 'cid.apps.googleusercontent.com';
const NOW = new Date('2030-01-02T03:04:05.000Z');
const keyPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...keyPair.publicKey.export({ format: 'jwk' }), kid: 'g1' };
const jwksCache = { getKey: async (uri, kid) => (kid === 'g1' ? jwk : null) };

function idToken(overrides = {}) {
  const iat = Math.floor(NOW.getTime() / 1000);
  const payload = { iss: GOOGLE_ISSUER, sub: '110248495921238986420', aud: CLIENT_ID, azp: CLIENT_ID, email: 'ada@example.com', email_verified: true, name: 'Ada Lovelace', nonce: 'n-1', iat, exp: iat + 3600, ...overrides };
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'g1', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${body}`), keyPair.privateKey).toString('base64url');
  return `${header}.${body}.${sig}`;
}

const provider = (extra = {}) => createGoogleProvider({ clientId: CLIENT_ID, clientSecret: 'sec', jwksCache, now: () => NOW, ...extra });

test('authorize URL asks for openid email profile with S256, state, nonce and the account chooser', () => {
  const url = new URL(provider().authorizeUrl({ state: 'st', nonce: 'n-1', codeChallenge: 'cc', redirectUri: 'https://x.test/v1/auth/oauth/google/callback' }));
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('scope'), 'openid email profile');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge'), 'cc');
  assert.equal(url.searchParams.get('state'), 'st');
  assert.equal(url.searchParams.get('nonce'), 'n-1');
  assert.equal(url.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(url.searchParams.get('prompt'), 'select_account');
  assert.equal(url.searchParams.has('client_secret'), false);
});

async function fakeTokenEndpoint(t, handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/token`;
}

test('exchangeCode posts the code, verifier and grant type, and returns only the ID token', async (t) => {
  let body;
  const tokenUrl = await fakeTokenEndpoint(t, async (req, res) => {
    body = await new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ access_token: 'at-1', id_token: 'h.p.s', token_type: 'Bearer' }));
  });
  const p = provider({ endpoints: { authorize: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl, jwksUri: 'https://unused.test/jwks' } });
  const tokens = await p.exchangeCode({ code: 'c', codeVerifier: 'v', redirectUri: 'https://x.test/cb' });
  assert.deepEqual(tokens, { idToken: 'h.p.s' });
  const form = new URLSearchParams(body);
  assert.equal(form.get('grant_type'), 'authorization_code');
  assert.equal(form.get('code_verifier'), 'v');
  assert.equal(form.get('redirect_uri'), 'https://x.test/cb');
});

test('exchangeCode failures carry PROVIDER_ERROR', async (t) => {
  const noToken = await fakeTokenEndpoint(t, (req, res) => { res.setHeader('content-type', 'application/json'); res.end('{"access_token":"x"}'); });
  await assert.rejects(provider({ endpoints: { tokenUrl: noToken } }).exchangeCode({ code: 'c', codeVerifier: 'v', redirectUri: 'r' }), { code: 'PROVIDER_ERROR' });
  const err = await fakeTokenEndpoint(t, (req, res) => { res.statusCode = 400; res.end('{}'); });
  await assert.rejects(provider({ endpoints: { tokenUrl: err } }).exchangeCode({ code: 'c', codeVerifier: 'v', redirectUri: 'r' }), { code: 'PROVIDER_ERROR' });
});

test('resolveIdentity keys on sub, carries the verified email and name', async () => {
  const identity = await provider().resolveIdentity({ idToken: idToken(), expectedNonce: 'n-1' });
  assert.deepEqual(identity, { issuer: GOOGLE_ISSUER, subject: '110248495921238986420', email: 'ada@example.com', emailVerified: true, displayName: 'Ada Lovelace' });
});

test('resolveIdentity accepts the bare accounts.google.com issuer and no other alias', async () => {
  const identity = await provider().resolveIdentity({ idToken: idToken({ iss: 'accounts.google.com' }), expectedNonce: 'n-1' });
  assert.equal(identity.issuer, GOOGLE_ISSUER);
  await assert.rejects(provider().resolveIdentity({ idToken: idToken({ iss: 'https://evil.example' }), expectedNonce: 'n-1' }), { code: 'PROVIDER_ERROR' });
});

test('resolveIdentity refuses a wrong nonce, no nonce, an unverified email, another audience, or an expired token', async () => {
  const p = provider();
  await assert.rejects(p.resolveIdentity({ idToken: idToken({ nonce: 'other' }), expectedNonce: 'n-1' }), { code: 'PROVIDER_ERROR' });
  await assert.rejects(p.resolveIdentity({ idToken: idToken(), expectedNonce: undefined }), { code: 'PROVIDER_ERROR' });
  await assert.rejects(p.resolveIdentity({ idToken: idToken({ email_verified: false }), expectedNonce: 'n-1' }), { code: 'PROVIDER_ERROR' });
  await assert.rejects(p.resolveIdentity({ idToken: idToken({ aud: 'someone-else', azp: 'someone-else' }), expectedNonce: 'n-1' }), { code: 'PROVIDER_ERROR' });
  await assert.rejects(p.resolveIdentity({ idToken: idToken({ exp: Math.floor(NOW.getTime() / 1000) - 3600 }), expectedNonce: 'n-1' }), { code: 'PROVIDER_ERROR' });
});

test('resolveIdentity refuses a token signed by a key Google did not publish', async () => {
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const [h, b] = idToken().split('.');
  const forged = `${h}.${b}.${crypto.sign('RSA-SHA256', Buffer.from(`${h}.${b}`), other.privateKey).toString('base64url')}`;
  await assert.rejects(provider().resolveIdentity({ idToken: forged, expectedNonce: 'n-1' }), { code: 'PROVIDER_ERROR' });
});
