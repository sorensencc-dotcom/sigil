import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EXACT_LOOPBACK_HOSTNAMES,
  isExactLoopbackHost,
  isLoopbackHost,
  isPublicHost,
} from './loopback-host.mjs';
import {
  isLoopbackHost as replyIsLoopbackHost,
  isPublicHost as replyIsPublicHost,
} from '../../cli/reply-url.mjs';

test('EXACT_LOOPBACK_HOSTNAMES is frozen and contains the three URL.hostname forms', () => {
  assert.equal(Object.isFrozen(EXACT_LOOPBACK_HOSTNAMES), true);
  assert.deepEqual(EXACT_LOOPBACK_HOSTNAMES, ['127.0.0.1', 'localhost', '[::1]']);
});

test('isExactLoopbackHost accepts exact loopback hostnames and bare ::1 case-insensitively', () => {
  for (const host of ['127.0.0.1', 'localhost', '[::1]', '::1', 'LOCALHOST', 'LocalHost']) {
    assert.equal(isExactLoopbackHost(host), true, String(host));
  }
});

test('isExactLoopbackHost rejects broadened, spoofed, and non-string values', () => {
  for (const host of [
    '127.0.0.2',
    'foo.localhost',
    '0.0.0.0',
    '::ffff:127.0.0.1',
    'localhost.evil.test',
    '',
    null,
    undefined,
  ]) {
    assert.equal(isExactLoopbackHost(host), false, String(host));
  }
});

test('reply-url re-exports the exact same isLoopbackHost and isPublicHost functions', () => {
  assert.equal(replyIsLoopbackHost, isLoopbackHost);
  assert.equal(replyIsPublicHost, isPublicHost);
});
