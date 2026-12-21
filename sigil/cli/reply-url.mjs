// sigil/cli/reply-url.mjs
// Checks for the reply URL that a room bridge sends to its bot. The bot is sent
// this URL, so it must not carry a credential. The email bridge's bot runs on
// another machine, so its URL must also name a host that machine can reach.
//
// Hosts are checked as written, after WHATWG URL parsing (which already turns
// `0x7f.1` and `2130706433` into `127.0.0.1`). No DNS lookup: a public name that
// resolves to a private address is not caught here.
import net from 'node:net';

// Loopback, also as an IPv4-mapped IPv6 address.
const LOOPBACK = new net.BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');

// Addresses another machine cannot use to reach this relay: loopback,
// unspecified, private, shared (CGNAT), link-local (cloud metadata), and the
// IPv6 unique-local and link-local ranges.
const NOT_PUBLIC = new net.BlockList();
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]]) NOT_PUBLIC.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10]]) NOT_PUBLIC.addSubnet(address, prefix, 'ipv6');

const bare = (hostname) => String(hostname ?? '').replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
const localhostName = (host) => host === 'localhost' || host.endsWith('.localhost');

export function isLoopbackHost(hostname) {
  const host = bare(hostname);
  if (localhostName(host)) return true;
  const family = net.isIP(host);
  return family === 4 ? LOOPBACK.check(host, 'ipv4') : family === 6 ? LOOPBACK.check(host, 'ipv6') : false;
}

export function isPublicHost(hostname) {
  const host = bare(hostname);
  if (!host || localhostName(host)) return false;
  const family = net.isIP(host);
  if (family === 4) return !NOT_PUBLIC.check(host, 'ipv4');
  if (family === 6) return !NOT_PUBLIC.check(host, 'ipv6');
  return true;
}

// allowLoopback: http on a loopback host is accepted (the Floor Warden webhook
// bridge in local development). Without it the URL must be https on a public host.
export function assertReplyUrl(replyUrl, flag, { allowLoopback = true } = {}) {
  let parsed = null;
  try { parsed = new URL(replyUrl); } catch { /* reported below */ }
  if (!allowLoopback && (parsed?.protocol !== 'https:' || !isPublicHost(parsed.hostname))) throw new Error(`--${flag} must use https on a public host`);
  const loopback = isLoopbackHost(parsed?.hostname);
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || (parsed.protocol === 'http:' && !loopback)) throw new Error(`--${flag} must use https, or http on loopback`);
  if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error(`--${flag} must not contain a user name, password, query string or fragment`);
}
