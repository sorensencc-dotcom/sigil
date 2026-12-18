import readline from 'node:readline';
import { createCodexHostRuntime, createClaudeHostRuntime } from './host-runtimes.mjs';
import { createClaudeProcessTask } from './claude-process-adapter.mjs';
import { loadIdentity, identityKeys } from '../../cli/identity.mjs';
import { RelayClient } from './relay-client.mjs';
import { LocalOutbox } from './local-outbox.mjs';
import { createRoomsRuntime } from './rooms-mcp-tools.mjs';
import { createMcpHandler, error } from './mcp-handler.mjs';

export { createMcpHandler };

export function startMcpStdioServer(runtime, input = process.stdin, options = {}) {
  const handler = createMcpHandler(runtime, options);
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (line) => { try { const message = JSON.parse(line); Promise.resolve(handler(message)).catch((cause) => error(message.id, -32000, cause.message)); } catch { error(null, -32700, 'Invalid JSON'); } });
  return rl;
}

function roomsRuntimeFromEnvironment(env, common) {
  if (!env.SIGIL_ROOMS_IDENTITY) return {};
  const identity = loadIdentity(env.SIGIL_ROOMS_IDENTITY);
  const relay = new RelayClient({ baseUrl: common.baseUrl, token: common.token });
  const outbox = new LocalOutbox({ privateKey: identityKeys(identity).privateKey, endpoint: { owner_id: identity.owner_id, endpoint_id: identity.endpoint_id, key_id: identity.key_id, kind: identity.kind } });
  return createRoomsRuntime({ relay, outbox });
}

export function runtimeFromEnvironment(env = process.env, overrides = {}) {
  const common = { baseUrl: env.SIGIL_CONNECTOR_URL, token: env.SIGIL_CONNECTOR_TOKEN, packagePermissions: (env.SIGIL_PACKAGE_PERMISSIONS ?? '').split(',').filter(Boolean), connectorGrants: (env.SIGIL_CONNECTOR_GRANTS ?? '').split(',').filter(Boolean) };
  if (!common.baseUrl || !common.token) throw new Error('SIGIL_CONNECTOR_URL and SIGIL_CONNECTOR_TOKEN are required');
  if ((env.SIGIL_RUNTIME ?? 'codex') === 'claude') {
    const processTask = overrides.processTask ?? (env.SIGIL_CLAUDE_PROCESS_COMMAND ? createClaudeProcessTask({ command: env.SIGIL_CLAUDE_PROCESS_COMMAND, args: env.SIGIL_CLAUDE_PROCESS_ARGS ? JSON.parse(env.SIGIL_CLAUDE_PROCESS_ARGS) : [] }) : async () => {
      throw Object.assign(new Error('Claude task processing is not configured; set SIGIL_CLAUDE_PROCESS_COMMAND'), { code: 'PROCESSING_UNAVAILABLE' });
    });
    return { ...createClaudeHostRuntime({ ...common, ...overrides, processTask }), ...roomsRuntimeFromEnvironment(env, common) };
  }
  return { ...createCodexHostRuntime({ ...common, ...overrides }), ...roomsRuntimeFromEnvironment(env, common) };
}

export function mcpOptionsFromEnvironment(env = process.env) {
  const packagePermissions = (env.SIGIL_PACKAGE_PERMISSIONS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const connectorGrants = (env.SIGIL_CONNECTOR_GRANTS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const toolsets = (env.SIGIL_MCP_TOOLSETS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const readOnly = env.SIGIL_MCP_READ_ONLY === '1' || env.SIGIL_MCP_READ_ONLY === 'true';
  return {
    ...(packagePermissions.length ? { packagePermissions } : {}),
    ...(connectorGrants.length ? { connectorGrants } : {}),
    ...(toolsets.length ? { toolsets } : {}),
    ...(readOnly ? { readOnly: true } : {}),
  };
}

if (process.argv[1]?.endsWith('mcp-stdio-server.mjs')) startMcpStdioServer(runtimeFromEnvironment(), process.stdin, mcpOptionsFromEnvironment());
