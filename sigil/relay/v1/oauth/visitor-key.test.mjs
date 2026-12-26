import test from 'node:test';
import assert from 'node:assert/strict';
import { assertTrustedProxyBind, createVisitorKey, parseTrustedProxy, visitorNetwork } from './visitor-key.mjs';

const secret = Buffer.alloc(32, 7);
const request = (address, remoteAddress = '127.0.0.1') => ({ headers: address === undefined ? {} : { 'cf-connecting-ip': address }, socket: { remoteAddress } });

test('--trusted-proxy is off by default and accepts only cloudflare', () => {
  assert.equal(parseTrustedProxy(undefined), null);
  assert.equal(parseTrustedProxy('cloudflare'), 'cloudflare');
  for (const value of ['', 'Cloudflare', 'nginx', 'constructor']) {
    assert.throws(() => parseTrustedProxy(value), /--trusted-proxy supports only "cloudflare"/, value);
  }
});

test('a trusted proxy is refused on any address but 127.0.0.1', () => {
  assert.doesNotThrow(() => assertTrustedProxyBind({ trustedProxy: 'cloudflare', address: '127.0.0.1' }));
  assert.doesNotThrow(() => assertTrustedProxyBind({ trustedProxy: null, address: '0.0.0.0' }));
  for (const address of ['0.0.0.0', '::', '::1', '192.168.1.5']) {
    assert.throws(() => assertTrustedProxyBind({ trustedProxy: 'cloudflare', address }), /--trusted-proxy requires the public listener on 127\.0\.0\.1/, address);
  }
});

test('an address becomes one IPv4 address or one IPv6 /64', () => {
  const cases = [
    ['203.0.113.7', '203.0.113.7'],
    [' 203.0.113.7 ', '203.0.113.7'],
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['2001:DB8:1:2::9', '2001:db8:1:2::/64'],
    ['2001:0db8:0001:0002:0000:0000:0000:0001', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['2001:db8:1:2:3:4:192.0.2.1', '2001:db8:1:2::/64'],
    ['::1', '0:0:0:0::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['::ffff:cb00:7107', '203.0.113.7'],
  ];
  for (const [address, network] of cases) assert.equal(visitorNetwork(address), network, address);
  for (const invalid of [undefined, null, '', 'x', '203.0.113', '203.0.113.7:443', '203.0.113.7, 198.51.100.1', '[::1]', ['203.0.113.7']]) {
    assert.equal(visitorNetwork(invalid), null, String(invalid));
  }
});

test('off: there is no visitor, whatever the header says', () => {
  const key = createVisitorKey({ secret });
  assert.equal(key(request('203.0.113.7')), null);
  assert.equal(key(request()), null);
});

test('on: one key per address, the same after a restart, without the address in it', () => {
  const key = createVisitorKey({ trustedProxy: 'cloudflare', secret });
  const first = key(request('203.0.113.7'));
  assert.match(first, /^ip:[0-9a-f]{32}$/);
  assert.equal(createVisitorKey({ trustedProxy: 'cloudflare', secret })(request('203.0.113.7')), first);
  assert.notEqual(key(request('203.0.113.8')), first);
  // Without the secret, the key cannot be matched to an address by trying them all.
  assert.notEqual(createVisitorKey({ trustedProxy: 'cloudflare', secret: Buffer.alloc(32, 8) })(request('203.0.113.7')), first);
});

test('on: a whole IPv6 /64 is one visitor and its neighbour is another', () => {
  const key = createVisitorKey({ trustedProxy: 'cloudflare', secret });
  assert.equal(key(request('2001:db8:1:2::1')), key(request('2001:db8:1:2:ffff:ffff:ffff:ffff')));
  assert.notEqual(key(request('2001:db8:1:2::1')), key(request('2001:db8:1:3::1')));
});

test('on: a missing or invalid header falls back to the socket address and warns once', () => {
  const warnings = [];
  const key = createVisitorKey({ trustedProxy: 'cloudflare', secret, logger: { warn: (entry) => warnings.push(entry) } });
  const fallback = key(request());
  assert.match(fallback, /^ip:[0-9a-f]{32}$/);
  assert.equal(key(request('not an address')), fallback);
  // Node joins a header that was sent twice with a comma.
  assert.equal(key(request('203.0.113.7, 198.51.100.1')), fallback);
  assert.equal(fallback, key(request('127.0.0.1')));
  assert.match(key({ headers: {}, socket: {} }), /^ip:[0-9a-f]{32}$/);
  assert.deepEqual(warnings, [{ event: 'public_listener.visitor_address_missing', header: 'cf-connecting-ip' }]);
});
