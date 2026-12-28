// sigil/bridges/v1/email-transport.mjs
// Email transport for createFloorWardenBridge: one wake email per invocation
// and at most one halt email, for a bot that has no webhook (Torque). See the
// transport contract in floor-warden-bridge.mjs.
import { buildHaltEmail, buildWakeEmail } from './email-wake-payload.mjs';
import { postOnce } from './floor-warden-webhook-transport.mjs';

export const WAKE_KINDS = ['mention', 'assignee', 'router'];
const FROM_NAME = 'Sigil Rooms';
// A bare address, no display name. It goes into headers and a URL path.
export const ADDRESS = /^[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)$/;

// AgentMail names the sender by inbox, whose id is the sender address.
const PROVIDERS = {
  agentmail: {
    url: ({ from }) => `https://api.agentmail.to/v0/inboxes/${encodeURIComponent(from)}/messages/send`,
    body: ({ to }, email) => ({ to: [to], ...email }),
  },
  resend: {
    url: () => 'https://api.resend.com/emails',
    body: ({ from, to }, email) => ({ from: `${FROM_NAME} <${from}>`, to: [to], ...email }),
  },
};
export const EMAIL_PROVIDERS = Object.keys(PROVIDERS);

const invalid = (message) => Object.assign(new Error(message), { code: 'INVALID_CONFIG' });

export function sendProviderEmail({ provider, apiKey, from, to, replyTo = null, subject, text, messageId, idempotencyKey, fetchImpl = globalThis.fetch, postTimeoutMs = 10_000 }) {
  if (!Object.hasOwn(PROVIDERS, provider)) throw invalid(`email provider must be one of ${EMAIL_PROVIDERS.join(', ')}`);
  if (!apiKey) throw invalid('email API key is required');
  if (!ADDRESS.test(from ?? '')) throw invalid('email sender must be a bare email address');
  if (!ADDRESS.test(to ?? '')) throw invalid('email recipient must be a bare email address');
  if (replyTo !== null && !ADDRESS.test(replyTo)) throw invalid('email reply-to must be a bare email address');
  const { url, body } = PROVIDERS[provider];
  const email = {
    subject,
    text,
    headers: { 'Message-ID': messageId },
    ...(replyTo ? { reply_to: replyTo } : {}),
  };
  return postOnce({
    fetchImpl,
    url: url({ from }),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}`, 'idempotency-key': idempotencyKey, 'user-agent': 'sigil-email-wake/1' },
    body: JSON.stringify(body({ from, to }, email)),
    timeoutMs: postTimeoutMs,
    // Both providers answer 409 while an earlier request with this key is still running.
    retryStatuses: [409],
  });
}

// provider  a key of PROVIDERS
// apiKey, from, to  read from env by the caller; errors here never quote them
// wakeOn    decided_by values that send an email; any other fails the invocation
export function createEmailTransport({ provider, apiKey, from, to, wakeOn = WAKE_KINDS, fetchImpl = globalThis.fetch, postTimeoutMs = 10_000 }) {
  if (!Object.hasOwn(PROVIDERS, provider)) throw invalid(`email provider must be one of ${EMAIL_PROVIDERS.join(', ')}`);
  if (!apiKey) throw invalid('email API key is required');
  const domain = ADDRESS.exec(from ?? '')?.[1];
  if (!domain) throw invalid('email sender must be a bare email address');
  if (!ADDRESS.test(to ?? '')) throw invalid('email recipient must be a bare email address');
  if (!wakeOn.length || !wakeOn.every((kind) => WAKE_KINDS.includes(kind))) throw invalid(`email wake kinds must be from ${WAKE_KINDS.join(', ')}`);
  const { url, body } = PROVIDERS[provider];
  return {
    label: 'email wake',
    title: 'Email wake',
    peer: 'provider',
    peerName: provider,
    secrets: [apiKey, to, encodeURIComponent(to), from, encodeURIComponent(from)],
    reasons: { rejected: 'EMAIL_REJECTED', unreachable: 'EMAIL_UNREACHABLE' },
    renderOnce: true,
    refuse: (invocation) => (wakeOn.includes(invocation.decided_by) ? null : 'EMAIL_WAKE_DISABLED'),
    buildForward: (context) => buildWakeEmail({ ...context, domain }),
    buildHalt: (context) => buildHaltEmail({ ...context, domain }),
    send: ({ subject, text, message_id: messageId, idempotency_key: idempotencyKey }) => sendProviderEmail({
      provider, apiKey, from, to, subject, text, messageId, idempotencyKey, fetchImpl, postTimeoutMs,
    }),
  };
}
