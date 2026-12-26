import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  validateServiceConfig,
  buildServicePlan,
  loadServiceConfigFile,
  ALLOWED_BRIDGES,
  ALLOWED_CONNECTORS,
} from './service-config.mjs';

test('ALLOWED_BRIDGES includes required bridge kinds', () => {
  assert.deepEqual(ALLOWED_BRIDGES, ['claude', 'codex', 'copilot', 'router', 'floor-warden', 'email']);
});

test('ALLOWED_CONNECTORS includes the KB-Sync MCP provider', () => {
  assert.deepEqual(ALLOWED_CONNECTORS, ['kb-sync']);
});

test('validateServiceConfig passes a complete, valid service config', () => {
  const config = {
    version: 1,
    relay: {
      port: 8791,
      ingress_port: 8796,
      public_port: 8797,
      domain: 'local',
      federation_mode: 'queue',
      registry: '.sigil/registry.json',
      identities: {
        federation: '.sigil/grokbot.identity.json',
        room_system: '.sigil/relay-system.identity.json',
        room_human: '.sigil/antigravity.identity.json',
      },
      secrets: {
        room_bot_key_wrap_key_env: 'SIGIL_ROOM_BOT_KEY_WRAP_KEY',
        room_key_wrap_key_env: 'SIGIL_ROOM_KEY_WRAP_KEY',
        floor_warden_reply_token_env: 'SIGIL_FLOOR_WARDEN_REPLY_TOKEN',
      },
    },
    agents: [
      {
        name: 'chief',
        identity: '.sigil/chief.identity.json',
        room_bridge: 'floor-warden',
        bridge_config: {
          bot_id: '016f0b34-f0da-49b2-a32f-482d6e635825',
          reply_url: 'https://sigil-ingress.rewritelabs.io',
          url_env: 'SIGIL_FLOOR_WARDEN_WEBHOOK_URL',
          key_env: 'SIGIL_FLOOR_WARDEN_WEBHOOK_KEY',
        },
      },
    ],
    rooms_web: {
      port: 5173,
      auth_mode: 'cookie',
      public_origin: 'https://rooms.rewritelabs.io',
    },
  };

  const result = validateServiceConfig(config, { checkFiles: false });
  assert.equal(result.ok, true);
  assert.equal(result.issues.length, 0);
});

test('validateServiceConfig flags missing relay or relay.port', () => {
  const result1 = validateServiceConfig({}, { checkFiles: false });
  assert.equal(result1.ok, false);
  assert.ok(result1.issues.some((i) => i.code === 'RELAY_REQUIRED'));

  const result2 = validateServiceConfig({ relay: {} }, { checkFiles: false });
  assert.equal(result2.ok, false);
  assert.ok(result2.issues.some((i) => i.code === 'RELAY_PORT_REQUIRED'));
  assert.ok(validateServiceConfig({ relay: null }).issues.some((i) => i.code === 'RELAY_REQUIRED'));
});

test('validateServiceConfig flags invalid and colliding ports', () => {
  const config = {
    relay: {
      port: 8791,
      ingress_port: 8792, // stream_port defaults to 8791 + 1 = 8792, so this collides!
    },
  };
  const result = validateServiceConfig(config, { checkFiles: false });
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((i) => i.code === 'PORT_COLLISION'));
});

test('validateServiceConfig flags invalid bridge kind and duplicate agent names', () => {
  const config = {
    relay: { port: 8791 },
    agents: [
      { name: 'bot1', identity: '.sigil/bot1.json', room_bridge: 'invalid-bridge' },
      { name: 'bot1', identity: '.sigil/bot2.json', room_bridge: 'claude' },
    ],
  };
  const result = validateServiceConfig(config, { checkFiles: false });
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((i) => i.code === 'BRIDGE_UNSUPPORTED'));
  assert.ok(result.issues.some((i) => i.code === 'AGENT_NAME_DUPLICATE'));
});

test('validateServiceConfig checks file existence when checkFiles is true', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-test-'));
  try {
    const config = {
      relay: {
        port: 8791,
        registry: 'missing-registry.json',
      },
      agents: [
        { name: 'agent1', identity: 'missing-identity.json' },
      ],
    };
    const result = validateServiceConfig(config, { checkFiles: true, basePath: tempDir });
    assert.equal(result.ok, false);
    assert.equal(result.issues.filter((i) => i.code === 'FILE_NOT_FOUND').length, 2);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('buildServicePlan generates planned commands and targets for all components', () => {
  const config = {
    version: 1,
    relay: {
      port: 8791,
      ingress_port: 8796,
      public_port: 8797,
      domain: 'local',
      registry: '.sigil/registry.json',
    },
    agents: [
      {
        name: 'chief',
        identity: '.sigil/chief.identity.json',
        room_bridge: 'floor-warden',
        bridge_config: {
          bot_id: 'bot123',
          reply_url: 'https://ingress.example.com',
          url_env: 'URL_ENV',
          key_env: 'KEY_ENV',
        },
      },
    ],
    rooms_web: {
      port: 5173,
      auth_mode: 'cookie',
    },
  };

  const plan = buildServicePlan(config, { platform: 'win32', nodePath: 'node.exe' });
  assert.equal(plan.platform, 'win32');
  assert.equal(plan.components.length, 3);
  assert.deepEqual(plan.components.map((component) => component.name), ['relay', 'agent-chief', 'rooms-web']);

  const relayComp = plan.components.find((c) => c.name === 'relay');
  assert.ok(relayComp);
  assert.deepEqual(relayComp.ports, [8791, 8792, 8796, 8797]);
  assert.equal(relayComp.supervisor_target.type, 'windows_task_scheduler');
  assert.equal(relayComp.supervisor_target.task_name, 'SigilStack_relay');

  const chiefComp = plan.components.find((c) => c.name === 'agent-chief');
  assert.ok(chiefComp);
  assert.ok(chiefComp.command.includes('--floor-warden-bot-id'));
  assert.ok(chiefComp.command.includes('bot123'));

  const webComp = plan.components.find((c) => c.name === 'rooms-web');
  assert.ok(webComp);
  assert.deepEqual(webComp.ports, [5173]);
});

test('buildServicePlan passes an email bridge its settings as flags', () => {
  const config = {
    version: 1,
    relay: { port: 8791, domain: 'local', registry: '.sigil/registry.json' },
    agents: [{
      name: 'torque',
      identity: '.sigil/torque.json',
      room_bridge: 'email',
      bridge_config: { provider: 'resend', api_key_env: 'KEY_ENV', from_env: 'FROM_ENV', to_env: 'TO_ENV', reply_url: 'https://ingress.example.com', bot_id: 'torque-fixture', wake_on: 'mention', reply_timeout_ms: 900000 },
    }],
  };
  const { command } = buildServicePlan(config, { platform: 'win32', nodePath: 'node.exe' }).components.find((c) => c.name === 'agent-torque');
  const line = Array.isArray(command) ? command.join(' ') : command;
  for (const flag of ['--room-bridge email', '--email-provider resend', '--email-api-key-env KEY_ENV', '--email-from-env FROM_ENV', '--email-to-env TO_ENV', '--email-reply-url https://ingress.example.com', '--email-bot-id torque-fixture', '--email-wake-on mention', '--reply-timeout-ms 900000', '--stream-url ws://127.0.0.1:8792/v1/stream']) {
    assert.ok(line.includes(flag), `${flag} missing from ${line}`);
  }
});

test('connector-only service config plans only the KB-Sync MCP component', () => {
  const basePath = path.join(os.tmpdir(), 'sigil kb-sync');
  const config = {
    version: 1,
    connectors: [{
      name: 'kb-sync',
      provider: 'kb-sync',
      port: 4411,
      relay_url: 'http://127.0.0.1:8791',
      identity: '.sigil/grokbot.identity.json',
    }],
  };
  const validation = validateServiceConfig(config, { basePath });
  assert.equal(validation.ok, true, JSON.stringify(validation.issues));

  const plan = buildServicePlan(config, { platform: 'win32', nodePath: 'node.exe', basePath });
  assert.deepEqual(plan.components.map((component) => component.name), ['connector-kb-sync']);
  const [connector] = plan.components;
  assert.deepEqual(connector.command, [
    'node.exe',
    'sigil/cli/connector-daemon.mjs',
    '--port', '4411',
    '--relay-url', 'http://127.0.0.1:8791',
    '--identity', '.sigil/grokbot.identity.json',
  ]);
  assert.deepEqual(connector.ports, [4411]);
  assert.deepEqual(connector.depends_on_ports, []);
  assert.equal(connector.supervisor_target.task_name, 'SigilStack_connector-kb-sync');
});

test('connector validation rejects unsupported providers and empty relay_url, but allows none', () => {
  const invalid = validateServiceConfig({
    connectors: [{ name: 'kb-sync', provider: 'unknown', port: 4411, identity: 'identity.json', relay_url: '' }],
  });
  assert.ok(invalid.issues.some((issue) => issue.code === 'CONNECTOR_PROVIDER_UNSUPPORTED'));
  assert.ok(invalid.issues.some((issue) => issue.code === 'CONNECTOR_RELAY_URL_INVALID'));
  assert.ok(!invalid.issues.some((issue) => issue.code === 'CONNECTOR_RELAY_URL_REQUIRED'));

  const roomConfig = validateServiceConfig({ agents: [] });
  assert.ok(roomConfig.issues.some((issue) => issue.code === 'RELAY_REQUIRED'));
});

test('memory-only connector without relay_url validates and plans no --relay-url', () => {
  const config = { connectors: [{ name: 'kb-sync', provider: 'kb-sync', port: 4412, identity: 'id.json' }] };
  const validation = validateServiceConfig(config);
  assert.equal(validation.ok, true, JSON.stringify(validation.issues));
  const [connector] = buildServicePlan(config, { platform: 'win32', nodePath: 'node.exe', basePath: os.tmpdir() }).components;
  assert.deepEqual(connector.command, ['node.exe', 'sigil/cli/connector-daemon.mjs', '--port', '4412', '--identity', 'id.json']);
  assert.deepEqual(connector.ports, [4412]);
  assert.deepEqual(connector.depends_on_ports, []);
});

test('loadServiceConfigFile loads valid json and throws on missing file or syntax error', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-cfg-test-'));
  try {
    const validFile = path.join(tempDir, 'service.json');
    fs.writeFileSync(validFile, JSON.stringify({ relay: { port: 8791 } }));
    const loaded = loadServiceConfigFile(validFile);
    assert.equal(loaded.relay.port, 8791);

    const badFile = path.join(tempDir, 'bad.json');
    fs.writeFileSync(badFile, '{ bad json');
    assert.throws(() => loadServiceConfigFile(badFile), /parse service config/);

    assert.throws(() => loadServiceConfigFile(path.join(tempDir, 'nonexistent.json')), /not found/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('docs/service-config.md example runs the relay on the Phase 7 domain', () => {
  // Phase 7 setup requires every endpoint's domain to match relayDomain
  // (phase7-setup-policy.mjs), and the approved bots are @rewritelabs.io
  // (issue #219). The documented example is what operators copy to
  // .sigil/service.json, so it must start the relay on that domain.
  const docPath = new URL('../../docs/service-config.md', import.meta.url);
  const doc = fs.readFileSync(docPath, 'utf8');
  const match = doc.match(/### Example `\.sigil\/service\.json`\s*```json\r?\n([\s\S]*?)```/);
  assert.ok(match, 'service-config.md is missing its example .sigil/service.json block');
  const config = JSON.parse(match[1]);
  const plan = buildServicePlan(config, { platform: 'win32', basePath: os.tmpdir() });
  const relay = plan.components.find((c) => c.name === 'relay');
  const i = relay.command.indexOf('--domain');
  assert.notEqual(i, -1, 'relay command has no --domain');
  assert.equal(relay.command[i + 1], 'rewritelabs.io');
});

test('validateServiceConfig accepts secrets and supervisor blocks and flags bad values', () => {
  const ok = validateServiceConfig({
    relay: { port: 8791 },
    secrets: { env_files: ['a.env'], file_env: { DB: 'db.txt' }, user_env: ['WRAP'], required: ['DB'] },
    supervisor: { logon_type: 's4u', run_level: 'highest' },
  });
  assert.equal(ok.ok, true, JSON.stringify(ok.issues));

  const bad = validateServiceConfig({
    relay: { port: 8791 },
    secrets: { env_files: 'a.env', file_env: ['x'], required: [1] },
    supervisor: { logon_type: 'password', run_level: 'admin' },
  });
  assert.equal(bad.ok, false);
  for (const code of ['SECRETS_ENV_FILES_INVALID', 'SECRETS_FILE_ENV_INVALID', 'SECRETS_REQUIRED_INVALID', 'SUPERVISOR_LOGON_TYPE_INVALID', 'SUPERVISOR_RUN_LEVEL_INVALID']) {
    assert.ok(bad.issues.some((i) => i.code === code), `expected ${code}`);
  }
});

test('buildServicePlan gives every component a task that runs the service runner from the project root', () => {
  const basePath = path.join(os.tmpdir(), 'sigil proj');
  const configPath = path.join(basePath, '.sigil', 'service.json');
  const plan = buildServicePlan({
    relay: { port: 8791 },
    agents: [{ name: 'bot', identity: 'C:\ids\bot.identity.json', room_bridge: 'floor-warden' }],
    rooms_web: { port: 5173 },
    supervisor: { logon_type: 's4u', run_level: 'highest' },
  }, { platform: 'win32', basePath, configPath, nodePath: 'C:\Program Files\nodejs\node.exe' });

  assert.deepEqual(plan.supervisor, { logon_type: 's4u', run_level: 'highest', start_at_startup: false, start_when_available: false });
  for (const comp of plan.components) {
    assert.equal(comp.task.execute, 'C:\Program Files\nodejs\node.exe');
    assert.equal(comp.task.working_directory, basePath);
    assert.ok(comp.task.arguments.includes(`service run ${comp.name}`), comp.task.arguments);
    assert.ok(comp.task.arguments.includes(`"${configPath}"`), 'config path with a space is quoted');
    assert.ok(comp.task.arguments.includes(`"${path.join(basePath, 'sigil', 'cli', 'sigil.mjs')}"`), 'absolute sigil.mjs, quoted');
  }

  const bot = plan.components.find((c) => c.name === 'agent-bot');
  assert.deepEqual(bot.depends_on_ports, [8791, 8792]);
  assert.deepEqual(plan.components.find((c) => c.name === 'relay').depends_on_ports, []);
  assert.deepEqual(plan.components.find((c) => c.name === 'rooms-web').depends_on_ports, [8791]);
});

test('buildServicePlan passes approval origins and rp id to relay up (#255)', () => {
  const plan = buildServicePlan({ relay: { port: 8791, approval_origins: ['https://relay.example.com', 'https://rooms.example.com'], rp_id: 'example.com' } }, { platform: 'win32', nodePath: 'node.exe', basePath: os.tmpdir() });
  const relay = plan.components.find((c) => c.name === 'relay');
  const args = relay.command.join(' ');
  assert.match(args, /--approval-origin https:\/\/relay\.example\.com --approval-origin https:\/\/rooms\.example\.com/);
  assert.match(args, /--rp-id example\.com/);
  const bare = buildServicePlan({ relay: { port: 8791 } }, { platform: 'win32', nodePath: 'node.exe', basePath: os.tmpdir() });
  assert.doesNotMatch(bare.components.find((c) => c.name === 'relay').command.join(' '), /--approval-origin|--rp-id/);
});

test('buildServicePlan defaults the supervisor to an interactive, limited task', () => {
  const plan = buildServicePlan({ relay: { port: 8791 } }, { platform: 'win32', basePath: os.tmpdir() });
  assert.deepEqual(plan.supervisor, { logon_type: 'interactive', run_level: 'limited', start_at_startup: false, start_when_available: false });
});

test('supervisor start_at_startup and start_when_available are opt-in booleans', () => {
  const supervisor = { logon_type: 's4u', run_level: 'highest', start_at_startup: true, start_when_available: true };
  const config = { relay: { port: 8791 }, supervisor };
  assert.equal(validateServiceConfig(config).ok, true);
  assert.deepEqual(buildServicePlan(config, { platform: 'win32', basePath: os.tmpdir() }).supervisor, supervisor);

  for (const key of ['start_at_startup', 'start_when_available']) {
    const bad = validateServiceConfig({ relay: { port: 8791 }, supervisor: { [key]: 'true' } });
    assert.ok(bad.issues.some((i) => i.code === 'SUPERVISOR_FLAG_INVALID' && i.path === `supervisor.${key}`), key);
  }
});

test('relay.trusted_proxy is passed to relay up, and is refused when wrong or without public_origin', () => {
  const relayArgs = (relay) => buildServicePlan({ version: 1, relay: { port: 8791, ...relay } }, { platform: 'win32', nodePath: 'node.exe' }).components.find((c) => c.name === 'relay').command.join(' ');
  assert.match(relayArgs({ public_origin: 'https://rooms.example.com', trusted_proxy: 'cloudflare' }), /--trusted-proxy cloudflare/);
  assert.doesNotMatch(relayArgs({ public_origin: 'https://rooms.example.com' }), /--trusted-proxy/);
  const codes = (relay) => validateServiceConfig({ version: 1, relay: { port: 8791, ...relay } }, { checkFiles: false }).issues.map((i) => i.code);
  assert.deepEqual(codes({ public_origin: 'https://rooms.example.com', trusted_proxy: 'nginx' }), ['TRUSTED_PROXY_INVALID']);
  assert.deepEqual(codes({ trusted_proxy: 'cloudflare' }), ['TRUSTED_PROXY_WITHOUT_PUBLIC_ORIGIN']);
});
