// sigil/cli/reply-url.mjs
// Checks for the reply URL that a room bridge sends to its bot. The bot is sent
// this URL, so it must not carry a credential. The email bridge's bot runs on
// another machine, so its URL must also name a host that machine can reach.
//
// Hosts are checked as written, after WHATWG URL parsing (which already turns
// `0x7f.1` and `2130706433` into `127.0.0.1`). No DNS lookup: a public name that
// resolves to a private address is not caught here.
import { isLoopbackHost, isPublicHost } from '../contracts/v1/loopback-host.mjs';

export { isLoopbackHost, isPublicHost };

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
