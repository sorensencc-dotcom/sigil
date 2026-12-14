import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const RELATIVE_FILES = [
  'sigil/cli/rooms-mcp-daemon.mjs',
  'docs/rooms-mcp-connector.md',
];

const RELAY_URL = /--relay-url http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/g;

test('--relay-url examples use relay.port, not the public listener', () => {
  const sample = JSON.parse(fs.readFileSync(path.join(repoRoot, 'docs/examples/service.example.json'), 'utf8'));
  const mainPort = String(sample.relay.port);
  const publicPort = String(sample.relay.public_port);

  for (const relative of RELATIVE_FILES) {
    const text = fs.readFileSync(path.join(repoRoot, relative), 'utf8');
    const ports = [...text.matchAll(RELAY_URL)].map((match) => match[1]);
    assert.ok(ports.length >= 1, `${relative} has no --relay-url http://127.0.0.1:<port> or --relay-url http://localhost:<port>`);
    for (const port of ports) {
      assert.notEqual(
        port,
        publicPort,
        `${relative} uses port ${port}; --relay-url must be the relay's main port relay.port because the connector routes are not served on the public listener`,
      );
      assert.equal(port, mainPort, `${relative} uses port ${port}; expected relay.port ${mainPort}`);
    }
  }
});
