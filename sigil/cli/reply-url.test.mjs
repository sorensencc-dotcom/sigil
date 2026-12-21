// Reply URL checks for the room bridges (sigil/cli/reply-url.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertReplyUrl, isLoopbackHost, isPublicHost } from './reply-url.mjs';

const email = (url) => () => assertReplyUrl(url, 'email-reply-url', { allowLoopback: false });
const webhook = (url) => () => assertReplyUrl(url, 'floor-warden-reply-url');

test('the email bridge accepts https on a public host', () => {
  for (const url of ['https://relay.example.test', 'https://relay.example.test/', 'https://relay.example.test:8443/base', 'https://203.0.113.7', 'https://[2001:db8::1]']) assert.doesNotThrow(email(url), url);
});

test('the email bridge refuses every loopback, unspecified, private and link-local host', () => {
  for (const url of [
    'https://localhost', 'https://localhost.', 'https://LOCALHOST', 'https://relay.localhost',
    'https://127.0.0.1', 'https://127.0.0.2', 'https://0x7f.1', 'https://2130706433',
    'https://0.0.0.0', 'https://10.1.2.3', 'https://172.16.0.1', 'https://172.31.255.255', 'https://192.168.1.10',
    'https://100.64.0.1', 'https://169.254.169.254',
    'https://[::1]', 'https://[::]', 'https://[::ffff:127.0.0.1]', 'https://[::ffff:10.0.0.1]', 'https://[fd00::1]', 'https://[fe80::1]',
  ]) assert.throws(email(url), /--email-reply-url must use https on a public host/, url);
});

test('the email bridge refuses http even on a public host', () => {
  assert.throws(email('http://relay.example.test'), /must use https on a public host/);
});

test('both bridges refuse a credential in the URL', () => {
  for (const url of ['https://someone@relay.example.test', 'https://relay.example.test/?token=x', 'https://relay.example.test/#x']) {
    assert.throws(email(url), /must not contain a user name, password, query string or fragment/, url);
    assert.throws(webhook(url), /must not contain a user name, password, query string or fragment/, url);
  }
});

test('the webhook bridge still takes http on loopback for local development', () => {
  for (const url of ['http://127.0.0.1:8765', 'http://localhost:8765', 'http://[::1]:8765', 'https://relay.example.test']) assert.doesNotThrow(webhook(url), url);
  for (const url of ['http://relay.example.test', 'http://10.0.0.5', 'ftp://relay.example.test', 'not a url']) assert.throws(webhook(url), /must use https, or http on loopback/, url);
});

test('host helpers', () => {
  assert.equal(isLoopbackHost('[::ffff:7f00:1]'), true);
  assert.equal(isLoopbackHost('127.255.0.1'), true);
  assert.equal(isLoopbackHost('relay.example.test'), false);
  assert.equal(isPublicHost(''), false);
  assert.equal(isPublicHost('172.32.0.1'), true, 'just outside 172.16.0.0/12');
  assert.equal(isPublicHost('relay.example.test.'), true);
});
