import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const harness = fs.readFileSync(new URL('../packages/sigil-rooms-web/e2e/relayHarness.ts', import.meta.url), 'utf8');
const roomsE2e = fs.readFileSync(new URL('../packages/sigil-rooms-web/e2e/rooms.e2e.ts', import.meta.url), 'utf8');
const liveDbLocal = fs.readFileSync(new URL('../sigil/scripts/live-db-local.mjs', import.meta.url), 'utf8');
const relayIngress = fs.readFileSync(new URL('../sigil/cli/relay-up-ingress.test.mjs', import.meta.url), 'utf8');

test('the Web relay harness allocates independent listener ports and waits for child teardown', () => {
  assert.match(harness, /const \[relayPort, streamPort\] = await Promise\.all\(\[freePort\(\), freePort\(\)\]\)/);
  assert.doesNotMatch(harness, /const streamPort = relayPort \+ 1/);
  assert.match(harness, /export async function stopChild\(child: ChildProcess\)/);
  assert.match(harness, /async stop\(\) \{\s*await stopChild\(child\)/s);
  assert.match(harness, /catch \(error\) \{\s*await stopChild\(child\)/s);
});

test('the Web E2E suite waits for its static server and relay to exit', () => {
  assert.match(roomsE2e, /if \(web\) await stopChild\(web\)/);
  assert.match(roomsE2e, /await harness\?\.stop\(\)/);
});

test('the live database helper does not inherit pg_ctl pipes', () => {
  assert.match(liveDbLocal, /spawn\(cmd, args, \{ stdio: 'ignore' \}\)/);
});

test('the relay ingress test shares its init fixture instead of spawning setup per case', () => {
  assert.match(relayIngress, /let initFixture;/);
  assert.match(relayIngress, /if \(!initFixture\)/);
  assert.match(relayIngress, /execFileSync\(process\.execPath, \[sigilCli, 'init'/);
});
