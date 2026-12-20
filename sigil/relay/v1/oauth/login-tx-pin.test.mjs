import test from 'node:test';
import assert from 'node:assert/strict';
import { pinMatches } from './login-tx.mjs';

const GITHUB = 'https://github.com';
const GOOGLE = 'https://accounts.google.com';

test('pinMatches: a subject pin needs the same issuer and subject', () => {
  const invite = { target_issuer: GITHUB, target_subject: '7', target_email: null };
  assert.equal(pinMatches(invite, { issuer: GITHUB, subject: '7' }), true);
  assert.equal(pinMatches(invite, { issuer: GITHUB, subject: '8' }), false);
  assert.equal(pinMatches(invite, { issuer: GOOGLE, subject: '7' }), false);
});

test('pinMatches: an email pin needs the same issuer and a verified email, compared without case', () => {
  const invite = { target_issuer: GOOGLE, target_subject: null, target_email: 'ada@example.com' };
  assert.equal(pinMatches(invite, { issuer: GOOGLE, subject: 'g', email: 'ADA@example.com', emailVerified: true }), true);
  assert.equal(pinMatches(invite, { issuer: GOOGLE, subject: 'g', email: 'ada@example.com', emailVerified: false }), false);
  assert.equal(pinMatches(invite, { issuer: GOOGLE, subject: 'g', email: 'ada@example.com' }), false);
  assert.equal(pinMatches(invite, { issuer: GOOGLE, subject: 'g', email: 'eve@example.com', emailVerified: true }), false);
  assert.equal(pinMatches(invite, { issuer: GITHUB, subject: 'g', email: 'ada@example.com', emailVerified: true }), false);
});

test('pinMatches: an invite with neither pin matches nothing', () => {
  assert.equal(pinMatches({ target_issuer: GITHUB, target_subject: null, target_email: null }, { issuer: GITHUB, subject: '' }), false);
});
