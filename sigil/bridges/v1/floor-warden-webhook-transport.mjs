// sigil/bridges/v1/floor-warden-webhook-transport.mjs
// The webhook half of the Floor Warden bridge: POST the full payload to the one
// "Sigil rooms" routine webhook. See the transport contract in
// floor-warden-bridge.mjs.
import { buildForwardPayload, buildHaltPayload, PAYLOAD_MAX_BYTES } from './floor-warden-payload.mjs';

// RFC 7230 token: the characters an HTTP header field name may use.
const HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function parseKeyHeader(spec) {
  const raw = String(spec ?? 'Authorization: Bearer');
  const colon = raw.indexOf(':');
  const name = (colon === -1 ? raw : raw.slice(0, colon)).trim().toLowerCase();
  let scheme = colon === -1 ? '' : raw.slice(colon + 1).trim();
  if (colon === -1 && name === 'authorization') scheme = 'Bearer';
  if (!HEADER_TOKEN.test(name)) throw Object.assign(new Error('Floor Warden key header name is not a valid HTTP header name'), { code: 'INVALID_CONFIG' });
  return { name, scheme };
}

function originOf(url) {
  try { return new URL(url).origin; } catch { return '[webhook]'; }
}

function webhookSecrets({ url, key }) {
  const list = [url, url.replace(/\/+$/, ''), encodeURI(url), key];
  try {
    const u = new URL(url);
    list.push(u.href, u.href.replace(/\/+$/, ''));
    if (u.pathname.length > 1) list.push(u.pathname + u.search, u.pathname);
    if (u.search.length > 1) list.push(u.search);
    for (const part of [u.username, u.password]) {
      if (!part) continue;
      list.push(part);
      try { list.push(decodeURIComponent(part)); } catch { /* not percent-encoded */ }
    }
  } catch { /* not a URL: the whole string is listed */ }
  return list;
}

// webhook { url, key, keyHeader? }: url and key are secrets read from env by
// the caller. keyHeader is "Name" or "Name: Scheme"; default
// "Authorization: Bearer". A bare "Authorization" also means Bearer; any other
// bare name carries the raw key.
export function createWebhookTransport({ webhook, fetchImpl = globalThis.fetch, postTimeoutMs = 10_000 }) {
  if (!webhook?.url || !webhook?.key) throw Object.assign(new Error('Floor Warden webhook URL and key are required'), { code: 'INVALID_CONFIG' });
  const header = parseKeyHeader(webhook.keyHeader);
  const origin = originOf(webhook.url);
  return {
    label: 'floor warden',
    title: 'Floor Warden',
    peer: 'webhook',
    peerName: origin,
    secrets: webhookSecrets(webhook),
    reasons: { rejected: 'FLOOR_WARDEN_REJECTED', unreachable: 'FLOOR_WARDEN_UNREACHABLE' },
    maxBytes: PAYLOAD_MAX_BYTES,
    buildForward: buildForwardPayload,
    buildHalt: buildHaltPayload,
    send: (payload) => {
      const headers = { 'content-type': 'application/json', [header.name]: header.scheme ? `${header.scheme} ${webhook.key}` : webhook.key };
      return postOnce({ fetchImpl, url: webhook.url, headers, body: JSON.stringify(payload), timeoutMs: postTimeoutMs });
    },
  };
}

// One POST, classified: ok (2xx) | reject (4xx other than the retryable ones)
// | retry (408, 429, `retryStatuses`, 5xx, other, network, timeout). `detail`
// may quote a fetch error, so the bridge scrubs it before use.
export async function postOnce({ fetchImpl, url, headers, body, timeoutMs, retryStatuses = [] }) {
  let response;
  try {
    response = await fetchImpl(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  } catch (error) {
    return { kind: 'retry', detail: error?.name === 'TimeoutError' ? 'timeout' : (error?.message ?? 'network error') };
  }
  try { await response.text?.(); } catch { /* body is not used */ }
  const status = Number(response.status);
  if (status >= 200 && status < 300) return { kind: 'ok', status };
  if (status >= 400 && status < 500 && ![408, 429, ...retryStatuses].includes(status)) return { kind: 'reject', status };
  return { kind: 'retry', detail: `HTTP ${status}` };
}
