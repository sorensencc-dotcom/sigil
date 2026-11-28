// sigil/cli/connector-daemon.mjs
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { parseArgs } from 'node:util';
import { createConnector } from '../connectors/v1/connector.mjs';
import { createConnectorServer } from '../connectors/v1/connector-server.mjs';
import { RelayClient } from '../connectors/v1/relay-client.mjs';
import { LocalInbox } from '../connectors/v1/local-inbox.mjs';
import { LocalOutbox } from '../connectors/v1/local-outbox.mjs';
import { loadIdentity } from './identity.mjs';

const options = {
  port: { type: 'string', default: '4411' },
  'relay-url': { type: 'string' },
  identity: { type: 'string', default: '.sigil/grokbot.identity.json' },
  token: { type: 'string' },
  'allowed-origin': { type: 'string', multiple: true },
  'handoff-pins': { type: 'string' }
};

function isExactHttpOrigin(value) {
  if (typeof value !== 'string' || value.length === 0 || value === '*') return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password || url.search || url.hash) return false;
  if (url.pathname !== '/' && url.pathname !== '') return false;
  return value === url.origin;
}

const { values } = parseArgs({ options, allowPositionals: true });
const port = parseInt(values.port, 10);
const relayUrl = values['relay-url'];
const identityPath = values.identity;

const allowedOrigins = [
  ...(values['allowed-origin'] ?? []),
  ...String(process.env.SIGIL_CONNECTOR_ALLOWED_ORIGINS ?? '').split(',').map((part) => part.trim()).filter(Boolean)
];
for (const origin of allowedOrigins) {
  if (!isExactHttpOrigin(origin)) {
    console.error(`Invalid allowed origin "${origin}". Use an http or https origin with no path, query, or "*".`);
    process.exit(1);
  }
}

// Keys whose signed room messages commit_handoff_memory accepts as evidence:
// a JSON array of { endpoint_id, key_id, public_key_spki }, or an exported
// transcript's { keys: [...] }. Without it, commit_handoff_memory refuses.
let handoffTrustedKeys = [];
if (values['handoff-pins']) {
  try {
    const pinDoc = JSON.parse(fs.readFileSync(values['handoff-pins'], 'utf8'));
    handoffTrustedKeys = Array.isArray(pinDoc) ? pinDoc : pinDoc.keys;
    if (!Array.isArray(handoffTrustedKeys)) throw new Error('expected an array of keys or a document with a keys array');
  } catch (error) {
    console.error(`Cannot read --handoff-pins ${values['handoff-pins']}: ${error.message}`);
    process.exit(1);
  }
}

if (!fs.existsSync(identityPath)) {
  console.error(`Identity file not found: ${identityPath}`);
  process.exit(1);
}

const identity = loadIdentity(identityPath);
const identityToken = typeof identity.connector_token === 'string' && identity.connector_token.length > 0 ? identity.connector_token : undefined;
const flagToken = typeof values.token === 'string' && values.token.length > 0 ? values.token : undefined;
if (!identityToken && !flagToken) {
  console.error('Refusing to start. The connector identity has no connector_token and --token was not set.');
  process.exit(1);
}
const connectorToken = identityToken ?? flagToken;
const privateKey = crypto.createPrivateKey(identity.private_key_pem ?? identity.private_key);

// Memory-only mode (no --relay-url): /mcp/memory works, relay-backed routes fail closed.
const noRelay = async () => {
  throw Object.assign(new Error('No relay configured for this connector'), { code: 'RELAY_NOT_CONFIGURED' });
};
const relay = relayUrl
  ? new RelayClient({
    baseUrl: relayUrl,
    token: identity.relay_token ?? identity.auth_token ?? identity.bearer_token ?? 'test_token'
  })
  : { sendEnvelope: noRelay, reconcileInbox: noRelay };

const outbox = new LocalOutbox({
  privateKey,
  endpoint: {
    endpoint_id: identity.endpoint_id,
    owner_id: identity.owner_id,
    key_id: identity.key_id ?? identity.keyId ?? `${identity.endpoint_id}#key-1`
  }
});

const inbox = new LocalInbox();

const connector = createConnector({
  relay,
  outbox,
  inbox
});

const connectorApp = createConnectorServer({
  connector,
  token: connectorToken,
  allowedCallers: [],
  handoffTrustedKeys,
  allowedOrigins
});

connectorApp.server.listen(port, '127.0.0.1', () => {
  console.log(`Sigil Connector HTTP Daemon listening on http://127.0.0.1:${port}`);
  console.log(relayUrl ? `Forwarding tasks to Relay: ${relayUrl}` : 'No relay configured: memory-only mode');
});
