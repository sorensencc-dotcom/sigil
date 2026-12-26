// Which visitor a request on the public listener came from, as a key for rate
// limits and refusal records.
//
// The listener takes connections only from its own host, so behind a tunnel
// every visitor arrives from 127.0.0.1. With --trusted-proxy cloudflare the
// relay reads the visitor's address from CF-Connecting-IP, which Cloudflare
// writes itself. Without the setting the header is ignored and there is no
// visitor key: a limit on 127.0.0.1 would lock everyone out at once.
//
// The key is an HMAC of the address, so no address is stored or logged. Its
// secret comes from the room wrap key, so the key, and the database counters
// under it, are the same after a restart.
import crypto from 'node:crypto';
import net from 'node:net';

const HEADERS = { cloudflare: 'cf-connecting-ip' };

export function parseTrustedProxy(value) {
  if (value === undefined) return null;
  if (!Object.hasOwn(HEADERS, value)) throw new Error(`sigil relay up: --trusted-proxy supports only "cloudflare", got "${value}"`);
  return value;
}

// Whoever can connect to the listener can write the header, so that must be
// the proxy on this host and nobody else.
export function assertTrustedProxyBind({ trustedProxy, address }) {
  if (trustedProxy && address !== '127.0.0.1') throw new Error(`sigil relay up: --trusted-proxy requires the public listener on 127.0.0.1, not ${address}`);
}

const ipv6Hextets = (address) => {
  // The URL parser writes every spelling of an address the same way.
  const [left, right] = new URL(`http://[${address}]`).hostname.slice(1, -1).split('::').map((part) => (part ? part.split(':') : []));
  return right ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
};

// One IPv4 address, or one IPv6 /64: a home or phone is given a whole /64, so
// counting single IPv6 addresses would limit nobody. null when not an address.
export function visitorNetwork(value) {
  const address = typeof value === 'string' ? value.trim().split('%')[0] : '';
  const family = net.isIP(address);
  if (family === 4) return address;
  if (family !== 6) return null;
  const hextets = ipv6Hextets(address);
  // ::ffff:a.b.c.d is an IPv4 address; its /64 would hold all of IPv4.
  if (hextets.slice(0, 6).join(':') === '0:0:0:0:0:ffff') {
    return hextets.slice(6).flatMap((h) => { const n = Number.parseInt(h, 16); return [n >> 8, n & 255]; }).join('.');
  }
  return `${hextets.slice(0, 4).join(':')}::/64`;
}

export function createVisitorKey({ trustedProxy = null, secret = null, logger = null } = {}) {
  if (!trustedProxy) return () => null;
  const header = HEADERS[trustedProxy];
  const hmacKey = Buffer.from(crypto.hkdfSync('sha256', secret, '', 'sigil/public-listener/visitor-key/v1', 32));
  let warned = false;
  return (request) => {
    let network = visitorNetwork(request.headers[header]);
    if (!network) {
      // Never unlimited: these requests all share the limits of the address
      // they came from. If the proxy strips the header, that is everyone.
      if (!warned) logger?.warn?.({ event: 'public_listener.visitor_address_missing', header });
      warned = true;
      network = visitorNetwork(request.socket?.remoteAddress) ?? 'unknown';
    }
    return `ip:${crypto.createHmac('sha256', hmacKey).update(network).digest('hex').slice(0, 32)}`;
  };
}
