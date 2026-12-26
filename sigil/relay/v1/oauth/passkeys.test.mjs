import test from 'node:test';
import assert from 'node:assert/strict';
import { createChallengeStore, userHandleFor, verifyAssertion, verifyRegistration } from './passkeys.mjs';
import { createSoftAuthenticator } from './soft-authenticator.mjs';

const ORIGIN = 'https://rooms.example.com';
const RP_ID = 'rooms.example.com';
const ctx = { origin: ORIGIN, rpId: RP_ID };

function register(alg = -7, opts = {}) {
  const auth = createSoftAuthenticator({ alg, rpId: RP_ID, origin: ORIGIN, ...opts });
  const result = verifyRegistration({ credential: auth.create({ challenge: 'reg-ch' }), challenge: 'reg-ch', ...ctx });
  const stored = { credential_id: result.credentialId, human_id: 'usr_ada', public_key: result.spki, algorithm: result.algorithm, sign_count: result.signCount };
  return { auth, result, stored };
}

for (const [alg, name] of [[-7, 'ES256'], [-8, 'EdDSA'], [-257, 'RS256']]) {
  test(`register then sign in with an ${name} passkey`, () => {
    const { auth, result, stored } = register(alg);
    assert.equal(result.algorithm, name);
    assert.equal(result.credentialId, auth.id);
    const { signCount } = verifyAssertion({ credential: auth.get({ challenge: 'login-ch' }), challenge: 'login-ch', ...ctx, stored });
    assert.equal(signCount, 1);
  });
}

test('registration refuses a wrong challenge, origin, rpId, ceremony type, or missing user verification', () => {
  const auth = createSoftAuthenticator({ rpId: RP_ID, origin: ORIGIN });
  const create = (o) => auth.create({ challenge: 'reg-ch', ...o });
  assert.throws(() => verifyRegistration({ credential: create(), challenge: 'other', ...ctx }), /challenge mismatch/);
  assert.throws(() => verifyRegistration({ credential: create({ clientOverrides: { origin: 'https://evil.example' } }), challenge: 'reg-ch', ...ctx }), /origin mismatch/);
  assert.throws(() => verifyRegistration({ credential: create({ rp: 'evil.example' }), challenge: 'reg-ch', ...ctx }), /rpId mismatch/);
  assert.throws(() => verifyRegistration({ credential: create({ clientOverrides: { type: 'webauthn.get' } }), challenge: 'reg-ch', ...ctx }), /wrong ceremony type/);
  assert.throws(() => verifyRegistration({ credential: create({ clientOverrides: { crossOrigin: true } }), challenge: 'reg-ch', ...ctx }), /cross-origin/);
  const noUv = createSoftAuthenticator({ rpId: RP_ID, origin: ORIGIN, userVerified: false });
  assert.throws(() => verifyRegistration({ credential: noUv.create({ challenge: 'reg-ch' }), challenge: 'reg-ch', ...ctx }), /user not verified/);
  const credential = create();
  assert.throws(() => verifyRegistration({ credential: { ...credential, type: 'password' }, challenge: 'reg-ch', ...ctx }), /wrong credential type/);
  assert.throws(() => verifyRegistration({ credential: { ...credential, id: 'AAAA' }, challenge: 'reg-ch', ...ctx }), /credential id mismatch/);
  assert.throws(() => verifyRegistration({ credential: { ...credential, response: { ...credential.response, attestationObject: 'not*base64' } }, challenge: 'reg-ch', ...ctx }), /base64url/);
});

test('sign-in refuses a bad signature, another credential, a wrong challenge, origin or rpId', () => {
  const { auth, stored } = register();
  assert.throws(() => verifyAssertion({ credential: auth.get({ challenge: 'c', tamper: true }), challenge: 'c', ...ctx, stored }), /signature invalid/);
  assert.throws(() => verifyAssertion({ credential: auth.get({ challenge: 'c' }), challenge: 'd', ...ctx, stored }), /challenge mismatch/);
  assert.throws(() => verifyAssertion({ credential: auth.get({ challenge: 'c', clientOverrides: { origin: 'https://evil.example' } }), challenge: 'c', ...ctx, stored }), /origin mismatch/);
  assert.throws(() => verifyAssertion({ credential: auth.get({ challenge: 'c', rp: 'evil.example' }), challenge: 'c', ...ctx, stored }), /rpId mismatch/);
  const other = register();
  assert.throws(() => verifyAssertion({ credential: other.auth.get({ challenge: 'c' }), challenge: 'c', ...ctx, stored }), /credential mismatch/);
  // The other passkey's assertion against its own id but this row's key fails the signature.
  assert.throws(() => verifyAssertion({ credential: other.auth.get({ challenge: 'c' }), challenge: 'c', ...ctx, stored: { ...stored, credential_id: other.auth.id } }), /signature invalid/);
});

test('a counter that does not advance is refused, but an authenticator that always reports 0 is fine', () => {
  const { auth, stored } = register();
  assert.throws(() => verifyAssertion({ credential: auth.get({ challenge: 'c', count: 3 }), challenge: 'c', ...ctx, stored: { ...stored, sign_count: 5 } }), /sign counter/);
  assert.equal(verifyAssertion({ credential: auth.get({ challenge: 'c', count: 6 }), challenge: 'c', ...ctx, stored: { ...stored, sign_count: 5 } }).signCount, 6);
  assert.equal(verifyAssertion({ credential: auth.get({ challenge: 'c', count: 0 }), challenge: 'c', ...ctx, stored: { ...stored, sign_count: 0 } }).signCount, 0);
});

test('a user handle, when sent, must be the stored human\'s', () => {
  const good = register(-7, { userHandle: userHandleFor('usr_ada') });
  assert.doesNotThrow(() => verifyAssertion({ credential: good.auth.get({ challenge: 'c' }), challenge: 'c', ...ctx, stored: good.stored }));
  const bad = register(-7, { userHandle: userHandleFor('usr_eve') });
  assert.throws(() => verifyAssertion({ credential: bad.auth.get({ challenge: 'c' }), challenge: 'c', ...ctx, stored: bad.stored }), /user handle mismatch/);
});

test('challenges are single use and expire', () => {
  let t = 0;
  const store = createChallengeStore({ now: () => t, ttlMs: 1000 });
  const c = store.issue('k');
  assert.equal(store.take('k'), c);
  assert.equal(store.take('k'), null);
  store.issue('k2');
  t = 2000;
  assert.equal(store.take('k2'), null);
});

test('one visitor may hold only maxPerVisitor challenges', () => {
  let t = 0;
  const store = createChallengeStore({ now: () => t, ttlMs: 1000, maxPerVisitor: 2 });
  store.issue('a1', 'ip:a');
  store.issue('a2', 'ip:a');
  assert.equal(store.hasRoomFor('ip:a'), false);
  assert.throws(() => store.issue('a3', 'ip:a'), { code: 'FLOW_CAP' });
  assert.doesNotThrow(() => store.issue('b1', 'ip:b'));
  for (const key of ['x1', 'x2', 'x3']) store.issue(key); // unknown visitors are not counted together
  store.take('a1');
  assert.equal(store.hasRoomFor('ip:a'), true);
  store.issue('a3', 'ip:a');
  t = 1000;
  assert.equal(store.hasRoomFor('ip:a'), true);
});
