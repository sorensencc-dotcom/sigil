// #255 relay step: the assertion route accepts a configured list of origins,
// reads origin, rpId and the user-verified flag only from signed data, and
// answers browser CORS on the assertion route for that list only.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { createRelayServer } from './http-server.mjs';

const RELAY = 'https://relay.example.com';
const ROOMS = 'https://rooms.example.com';
const RP_ID = 'example.com';

function call(port, method, path, { body, headers = {} } = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path, headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let parsed = null; try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; } resolve({ status: res.statusCode, headers: res.headers, body: parsed }); });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function withServer(options, fn) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const challenges = new Map();
  const server = createRelayServer({
    approvalChallenges: challenges,
    authenticate: async () => ({ endpoint_id: 'ep_codex' }),
    lookupHumanCredential: async (credentialId) => ({ credentialId, endpointId: 'ep_codex', humanId: 'usr_1', type: 'webauthn', status: 'active', publicKey }),
    ...options,
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  try {
    const newChallenge = async () => {
      const created = await call(port, 'POST', '/v1/approval-challenges', { body: { action_hash: 'sha256:abc', callback_url: 'http://127.0.0.1:4567/callback' } });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      return challenges.get(created.body.challenge_id);
    };
    // Signs a WebAuthn assertion as a browser at `origin` would, for `rpId`.
    const sign = (challenge, { origin, rpId = RP_ID, flags = 0x05 }) => {
      const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: challenge.webauthnChallenge, origin })).toString('base64url');
      const authenticatorData = Buffer.concat([crypto.createHash('sha256').update(rpId).digest(), Buffer.from([flags, 0, 0, 0, 1])]).toString('base64url');
      const signedBytes = Buffer.concat([Buffer.from(authenticatorData, 'base64url'), crypto.createHash('sha256').update(Buffer.from(clientDataJSON, 'base64url')).digest()]);
      return { credential_id: 'cred_1', client_data_json: clientDataJSON, authenticator_data: authenticatorData, signature: crypto.sign(null, signedBytes, privateKey).toString('base64url') };
    };
    const post = (challenge, body, headers) => call(port, 'POST', `/v1/approval-challenges/${challenge.id}/assertion`, { body, headers });
    await fn({ port, newChallenge, sign, post });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const configured = { relayOrigin: RELAY, rpId: RP_ID, approvalOrigins: [RELAY, ROOMS] };

test('an assertion from a listed origin with the configured rpId verifies', async () => {
  await withServer(configured, async ({ newChallenge, sign, post }) => {
    const challenge = await newChallenge();
    const res = await post(challenge, sign(challenge, { origin: ROOMS }));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.actorId, 'usr_1');
  });
});

test('an assertion from an origin not in the list is rejected', async () => {
  await withServer(configured, async ({ newChallenge, sign, post }) => {
    const challenge = await newChallenge();
    const res = await post(challenge, sign(challenge, { origin: 'https://evil.example.com' }));
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'APPROVAL_REQUIRED');
  });
});

test('an assertion signed for another rpId is rejected', async () => {
  await withServer(configured, async ({ newChallenge, sign, post }) => {
    const challenge = await newChallenge();
    const res = await post(challenge, sign(challenge, { origin: ROOMS, rpId: 'rooms.example.com' }));
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'APPROVAL_REQUIRED');
  });
});

test('without a configured list only the relay origin is accepted', async () => {
  await withServer({ relayOrigin: RELAY, rpId: RP_ID }, async ({ newChallenge, sign, post }) => {
    const own = await newChallenge();
    assert.equal((await post(own, sign(own, { origin: RELAY }))).status, 200);
    const other = await newChallenge();
    const res = await post(other, sign(other, { origin: ROOMS }));
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'APPROVAL_REQUIRED');
  });
});

test('the default list follows a relayOrigin that depends on the request', async () => {
  await withServer({ relayOrigin: () => RELAY, rpId: RP_ID }, async ({ newChallenge, sign, post }) => {
    const challenge = await newChallenge();
    assert.equal((await post(challenge, sign(challenge, { origin: RELAY }))).status, 200);
  });
});

test('origin and policy fields in the request body change nothing', async () => {
  const forged = { origin: ROOMS, rpId: RP_ID, rp_id: RP_ID, userVerified: true, approvalOrigins: ['https://evil.example.com'], allowedOrigins: ['https://evil.example.com'], relayOrigin: 'https://evil.example.com' };
  await withServer(configured, async ({ newChallenge, sign, post }) => {
    const wrongOrigin = await newChallenge();
    const a = await post(wrongOrigin, { ...sign(wrongOrigin, { origin: 'https://evil.example.com' }), ...forged });
    assert.equal(a.status, 409, 'body origin must not override the signed origin');
    const noUv = await newChallenge();
    const b = await post(noUv, { ...sign(noUv, { origin: ROOMS, flags: 0x01 }), ...forged });
    assert.equal(b.status, 409, 'body userVerified must not override the signed flag');
    const wrongRp = await newChallenge();
    const c = await post(wrongRp, { ...sign(wrongRp, { origin: ROOMS, rpId: 'evil.example.com' }), ...forged, rpId: 'evil.example.com', rp_id: 'evil.example.com' });
    assert.equal(c.status, 409, 'body rpId must not override the configured rpId');
    const good = await newChallenge();
    assert.equal((await post(good, { ...sign(good, { origin: ROOMS }), ...forged })).status, 200, 'extra body fields do not break a valid assertion');
  });
});

const preflight = (origin) => ({ origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' });

test('a preflight from a listed origin gets CORS headers on the assertion route', async () => {
  await withServer(configured, async ({ port }) => {
    const res = await call(port, 'OPTIONS', '/v1/approval-challenges/abc/assertion', { headers: preflight(ROOMS) });
    assert.equal(res.status, 204);
    assert.equal(res.headers['access-control-allow-origin'], ROOMS);
  });
});

test('a preflight from an unlisted origin gets no CORS headers', async () => {
  await withServer(configured, async ({ port }) => {
    const res = await call(port, 'OPTIONS', '/v1/approval-challenges/abc/assertion', { headers: preflight('https://evil.example.com') });
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  });
});

test('a browser origin that is not an approval origin gets no CORS on the assertion route', async () => {
  await withServer({ ...configured, approvalOrigins: [RELAY], allowedOrigins: [ROOMS] }, async ({ port }) => {
    const res = await call(port, 'OPTIONS', '/v1/approval-challenges/abc/assertion', { headers: preflight(ROOMS) });
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  });
});

test('every assertion response to a listed origin carries CORS, errors included', async () => {
  await withServer(configured, async ({ port, newChallenge, sign, post }) => {
    const missing = await call(port, 'POST', '/v1/approval-challenges/nope/assertion', { body: {}, headers: { origin: ROOMS } });
    assert.equal(missing.status, 404);
    assert.equal(missing.headers['access-control-allow-origin'], ROOMS);
    const challenge = await newChallenge();
    const ok = await post(challenge, sign(challenge, { origin: ROOMS }), { origin: ROOMS });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['access-control-allow-origin'], ROOMS);
  });
});
