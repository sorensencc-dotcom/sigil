import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveStreamUrl } from './send-with-receipt.mjs';

test('the stream URL is the relay port + 1, counting a default port', () => {
  assert.equal(deriveStreamUrl('http://127.0.0.1:8787'), 'ws://127.0.0.1:8788/v1/stream');
  assert.equal(deriveStreamUrl('https://relay.example.test'), 'wss://relay.example.test:444/v1/stream');
  assert.equal(deriveStreamUrl('http://relay.example.test'), 'ws://relay.example.test:81/v1/stream');
});
