// Shared loopback hostname helpers for cli/, relay/, and connectors/.
// Use isExactLoopbackHost / EXACT_LOOPBACK_HOSTNAMES for security checks
// (OAuth redirects, approval callbacks, local dev origins). Use isLoopbackHost
// / isPublicHost only where the broad definition (127.0.0.0/8, *.localhost)
// is explicitly intended, such as reply URLs.
import net from 'node:net';

// Exact forms URL.hostname returns for loopback.
export const EXACT_LOOPBACK_HOSTNAMES = Object.freeze(['127.0.0.1', 'localhost', '[::1]']);
const EXACT_LOOPBACK_SET = new Set([...EXACT_LOOPBACK_HOSTNAMES, '::1']);

export function isExactLoopbackHost(hostname) {
  if (typeof hostname !== 'string') return false;
  return EXACT_LOOPBACK_SET.has(hostname.toLowerCase());
}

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
