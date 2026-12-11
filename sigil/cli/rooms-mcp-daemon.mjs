// sigil/cli/rooms-mcp-daemon.mjs
// Runs the Sigil rooms remote MCP server for a Claude custom connector.
// It listens on loopback; a tunnel publishes it at --public-url.
//
//   node sigil/cli/rooms-mcp-daemon.mjs \
//     --identity .sigil/claude.identity.json \
//     --relay-url http://127.0.0.1:8797 \
//     --public-url https://rooms-mcp.example.com \
//     --authorize-url https://rooms.example.com/v1/connector-oauth/authorize
import { parseArgs } from 'node:util';
import fs from 'node:fs';
import { RelayClient } from '../connectors/v1/relay-client.mjs';
import { LocalOutbox } from '../connectors/v1/local-outbox.mjs';
import { createRoomsRuntime } from '../connectors/v1/rooms-mcp-tools.mjs';
import { createRoomsMcpHttpServer, ROOMS_MCP_PATH } from '../connectors/v1/rooms-mcp-http.mjs';
import { loadIdentity, identityKeys } from './identity.mjs';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4412' },
    identity: { type: 'string' },
    'relay-url': { type: 'string' },
    'public-url': { type: 'string' },
    'authorize-url': { type: 'string' },
    'allowed-origin': { type: 'string', multiple: true },
  },
});

function fail(message) { console.error(message); process.exit(1); }

for (const flag of ['identity', 'relay-url', 'public-url', 'authorize-url']) {
  if (!values[flag]) fail(`--${flag} is required`);
}
if (!fs.existsSync(values.identity)) fail(`Identity file not found: ${values.identity}`);
const port = Number.parseInt(values.port, 10);
if (!Number.isInteger(port) || port < 1 || port > 65535) fail('--port must be a port number');

const identity = loadIdentity(values.identity);
if (identity.kind && identity.kind !== 'agent') fail('The rooms connector must run as an agent identity');
const relayToken = identity.relay_token ?? identity.auth_token ?? identity.bearer_token;
if (typeof relayToken !== 'string' || !relayToken) fail('The identity has no relay token');

const relay = new RelayClient({ baseUrl: values['relay-url'], token: relayToken });
const outbox = new LocalOutbox({
  privateKey: identityKeys(identity).privateKey,
  endpoint: { owner_id: identity.owner_id, endpoint_id: identity.endpoint_id, key_id: identity.key_id, kind: identity.kind },
});
const runtime = createRoomsRuntime({ relay, outbox });

let app;
try {
  app = createRoomsMcpHttpServer({
    runtime,
    relayUrl: values['relay-url'],
    relayToken,
    publicUrl: values['public-url'],
    authorizeUrl: values['authorize-url'],
    ...(values['allowed-origin']?.length ? { allowedOrigins: values['allowed-origin'] } : {}),
    logger: console,
  });
} catch (cause) { fail(cause.message); }

app.server.listen(port, '127.0.0.1', () => {
  console.log(`Sigil rooms MCP listening on http://127.0.0.1:${port}${ROOMS_MCP_PATH}`);
  console.log(`Connector URL for Claude: ${new URL(values['public-url']).origin}${ROOMS_MCP_PATH}`);
});
