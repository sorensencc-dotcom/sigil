// `sigil agent run --room-bridge email` flag handling. The relay URL is a dead
// port, so no delivery ever arrives and no provider is ever called.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const sigilCli = fileURLToPath(new URL('./sigil.mjs', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-email-run-test-'));
test.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows process exit release */ } });

const random = () => crypto.randomBytes(18).toString('hex');
const relayToken = random();
const env = { SIGIL_TEST_EMAIL_KEY: random(), SIGIL_TEST_EMAIL_FROM: `from-${random()}@example.test`, SIGIL_TEST_EMAIL_TO: `to-${random()}@example.test` };
const FLAGS = {
  '--email-provider': 'agentmail',
  '--email-api-key-env': 'SIGIL_TEST_EMAIL_KEY',
  '--email-from-env': 'SIGIL_TEST_EMAIL_FROM',
  '--email-to-env': 'SIGIL_TEST_EMAIL_TO',
  '--email-reply-url': 'https://relay.example.test',
};

// Runs the CLI until it exits or prints its daemon banner, then kills it.
async function run({ flags = {}, omit = [], extraEnv = {}, botId = 'torque-fixture' } = {}) {
  const cwd = fs.mkdtempSync(path.join(root, 'run-'));
  const identity = path.join(cwd, 'bot.json');
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(identity, JSON.stringify({ owner_id: 'hum_test', endpoint_id: 'ep_test_torque', key_id: 'key_test', kind: 'agent', status: 'active', public_key_pem: publicKey.export({ type: 'spki', format: 'pem' }), relay_token: relayToken, receive_only: true, ...(botId && { bot_id: botId }) }));
  const args = Object.entries({ ...FLAGS, ...flags }).filter(([flag]) => !omit.includes(flag)).map(([flag, value]) => `${flag}=${value}`);
  const child = spawn(process.execPath, [sigilCli, 'agent', 'run', '--identity', identity, '--relay-url', 'http://127.0.0.1:1', '--config', path.join(cwd, 'none.json'), '--room-bridge', 'email', ...args], { cwd, env: { ...process.env, SIGIL_IDENTITY: '', ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let started = false;
  const collect = (chunk) => { out += chunk; if (!started && /Press Ctrl\+C to stop/.test(out)) { started = true; child.kill(); } };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  await new Promise((resolve) => child.once('close', resolve));
  for (const value of [...Object.values(env), relayToken]) assert.ok(!out.includes(value), 'a value from the environment or the identity was printed');
  return { started, out };
}

describe('sigil agent run --room-bridge email', () => {
  test('starts with a receive-only identity, a 60 minute deadline and every wake kind', async () => {
    const { started, out } = await run();
    assert.ok(started, out);
    assert.match(out, /Room bridge: email \(bot torque-fixture, provider agentmail, wakes on mention,assignee,router, reply deadline 3600000 ms,/);
  });

  test('--reply-timeout-ms, --email-wake-on and --email-bot-id override the defaults', async () => {
    const { started, out } = await run({ botId: null, flags: { '--reply-timeout-ms': '5000', '--email-wake-on': 'mention', '--email-bot-id': 'from-flag', '--email-provider': 'resend' } });
    assert.ok(started, out);
    assert.match(out, /email \(bot from-flag, provider resend, wakes on mention, reply deadline 5000 ms,/);
  });

  for (const flag of Object.keys(FLAGS)) {
    test(`without ${flag} it fails naming the flag`, async () => {
      const { started, out } = await run({ omit: [flag] });
      assert.equal(started, false);
      assert.ok(out.includes(`requires ${flag}`), out);
    });
  }

  for (const name of Object.keys(env)) {
    test(`with ${name} unset it fails naming the variable`, async () => {
      const { started, out } = await run({ extraEnv: { [name]: '' } });
      assert.equal(started, false);
      assert.ok(out.includes(`environment variable ${name}`), out);
    });
  }

  for (const [label, options, message] of [
    ['an unknown provider', { flags: { '--email-provider': 'smtp' } }, /--email-provider agentmail\|resend/],
    ['a public http reply URL', { flags: { '--email-reply-url': 'http://relay.example.test' } }, /--email-reply-url must use https/],
    ['a loopback reply URL', { flags: { '--email-reply-url': 'http://127.0.0.1:8765' } }, /--email-reply-url must use https on a public host/],
    ['an https reply URL on a private address', { flags: { '--email-reply-url': 'https://10.0.0.5' } }, /--email-reply-url must use https on a public host/],
    ['an https reply URL on the metadata address', { flags: { '--email-reply-url': 'https://169.254.169.254' } }, /--email-reply-url must use https on a public host/],
    ['a reply URL with a user name', { flags: { '--email-reply-url': 'https://someone@relay.example.test' } }, /--email-reply-url must not contain/],
    ['a reply URL with a query string', { flags: { '--email-reply-url': 'https://relay.example.test/?a=b' } }, /--email-reply-url must not contain/],
    ['an unknown wake kind', { flags: { '--email-wake-on': 'everyone' } }, /email wake kinds must be from/],
    ['a bot id that contradicts the identity', { flags: { '--email-bot-id': 'other' } }, /--email-bot-id does not match/],
    ['a malformed sender address', { extraEnv: { SIGIL_TEST_EMAIL_FROM: 'not an address' } }, /sender must be a bare email address/],
  ]) {
    test(`refuses ${label}`, async () => {
      const { started, out } = await run(options);
      assert.equal(started, false);
      assert.match(out, message);
    });
  }
});
