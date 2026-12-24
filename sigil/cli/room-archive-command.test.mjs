import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ARCHIVE_DIR, DEFAULT_ROOM_VERIFY_RECORD, runRoomArchive } from './room-archive-command.mjs';
import { runVerify } from './transcript-commands.mjs';
import { makeFixture } from '../contracts/v1/transcript-fixture.mjs';

const NOW = new Date('2026-12-24T12:00:00.000Z');
const DB = 'postgres://sigil@127.0.0.1/sigil';

test('the installed CLI dispatches room archive and both ops commands', (t) => {
  const s = setup(t);
  const cli = fileURLToPath(new URL('../../bin/sigil.mjs', import.meta.url));
  const env = { ...process.env };
  delete env.SIGIL_DATABASE_URL;
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: s.dir, env, encoding: 'utf8', timeout: 10_000, windowsHide: true });
  const archive = run('room', 'archive', '--room', 'room_smoke', '--record', s.record, '--json');
  assert.equal(archive.status, 1, archive.stderr);
  assert.equal(JSON.parse(archive.stdout).ok, false);
  assert.deepEqual(s.records(), [JSON.parse(archive.stdout)]);

  const metrics = run('ops', 'metrics', '--room', 'room_smoke');
  assert.equal(metrics.status, 2, metrics.stderr);
  assert.match(metrics.stderr, /SIGIL_DATABASE_URL/);

  const workarounds = path.join(s.dir, 'workarounds.jsonl');
  const workaround = run('ops', 'workaround', '--note', 'fixture only', '--workarounds', workarounds);
  assert.equal(workaround.status, 0, workaround.stderr);
  assert.equal(JSON.parse(fs.readFileSync(workarounds, 'utf8')).note, 'fixture only');
});

// Every run gets its own env, folder and fake repository: nothing here may
// reach the database or the .sigil folder of the machine running the tests.
function setup(t, { fixture = makeFixture(), openRepository } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-archive-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const record = path.join(dir, 'state', 'room-verify.jsonl');
  const outDir = path.join(dir, 'exports');
  const opened = [];
  const lines = [];
  let closed = 0;
  const repository = {
    async listRoomMessages(roomId, after, limit) {
      return fixture.entries.filter((e) => e.envelope.conversation_id === roomId && BigInt(e.room_seq) > after).slice(0, limit);
    },
    async lookupTrustedEndpoint() {
      const [key] = fixture.keys;
      return { keys: new Map([[key.key_id, { public_key: Buffer.from(key.public_key_spki, 'base64url'), status: key.status, valid_from: key.valid_from, valid_until: null }]]) };
    },
  };
  const deps = {
    env: { SIGIL_DATABASE_URL: DB },
    now: () => NOW,
    openRepository: openRepository ?? (async (url) => { opened.push(url); return { repository, close: async () => { closed += 1; } }; }),
    out: (line) => lines.push(line),
  };
  const run = (args = [], overrides = {}) => runRoomArchive(['--room', 'room_test', '--out-dir', outDir, '--record', record, ...args], { ...deps, ...overrides });
  const records = () => fs.readFileSync(record, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { dir, record, outDir, opened, lines, run, records, deps, closed: () => closed };
}

test('defaults stay under the gitignored .sigil folder, because exports hold plaintext room content', () => {
  assert.equal(path.dirname(DEFAULT_ARCHIVE_DIR), '.sigil');
  assert.equal(DEFAULT_ROOM_VERIFY_RECORD, path.join('.sigil', 'room-verify.jsonl'));
});

test('a good room is exported to a dated file that verifies, and one passing line is recorded', async (t) => {
  const s = setup(t);
  assert.equal(await s.run(), 0);
  const [{ file }] = s.records();
  assert.match(path.basename(file), /^room_test-20261224T120000\.000Z-[a-f0-9-]+\.json$/);
  assert.deepEqual(s.records(), [{ at: NOW.toISOString(), room_id: 'room_test', ok: true, entries: 4, problems: [], file }]);
  assert.equal(await runVerify([file], { out: () => {} }), 0);
  assert.deepEqual([s.opened, s.closed()], [[DB], 1]);

  assert.equal(await s.run(), 0);
  assert.equal(s.records().length, 2);
  assert.notEqual(s.records()[1].file, file);
  assert.equal(fs.readdirSync(s.outDir).length, 2);
});

test('a tampered entry exits 1, names the entry in the record, and keeps the export as evidence', async (t) => {
  const fixture = makeFixture();
  fixture.entries[2].envelope.body.text = 'forged';
  const s = setup(t, { fixture });
  assert.equal(await s.run(), 1);
  const [line] = s.records();
  assert.deepEqual([line.ok, line.entries, line.problems.length], [false, 4, 1]);
  assert.match(line.problems[0], /entry 3 \(room_seq 3, msg_3\)/);
  assert.equal(JSON.stringify(line).includes('forged'), false);
  assert.ok(fs.existsSync(line.file));
  assert.ok(s.lines.some((l) => l.startsWith('FAILED')));
});

test('a room with no entries fails, so a mistyped room id cannot record a pass every week', async (t) => {
  const s = setup(t);
  assert.equal(await runRoomArchive(['--room', 'room_typo', '--out-dir', s.outDir, '--record', s.record], s.deps), 1);
  const [line] = s.records();
  assert.deepEqual([line.room_id, line.ok, line.entries, line.file], ['room_typo', false, 0, null]);
  assert.match(line.problems[0], /no entries/);
  assert.equal(fs.existsSync(s.outDir), false);
});

test('export failures are recorded and exit 1', async (t) => {
  const refused = setup(t, { openRepository: async () => { throw Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' }); } });
  assert.equal(await refused.run(), 1);
  assert.deepEqual(refused.records(), [{ at: NOW.toISOString(), room_id: 'room_test', ok: false, entries: 0, problems: ['archive failed: ECONNREFUSED'], file: null }]);

  let closed = false;
  const lost = setup(t, { openRepository: async () => ({ repository: { listRoomMessages: async () => { throw new Error('connection terminated'); } }, close: async () => { closed = true; } }) });
  assert.equal(await lost.run(), 1);
  assert.deepEqual(lost.records()[0].problems, ['archive failed: unexpected error']);
  assert.ok(lost.lines.every((line) => !line.includes('connection terminated')));
  assert.equal(closed, true);

  const noDatabase = setup(t);
  assert.equal(await noDatabase.run([], { env: {} }), 1);
  assert.match(noDatabase.records()[0].problems[0], /SIGIL_DATABASE_URL/);

  const blocked = setup(t);
  fs.writeFileSync(blocked.outDir, 'a file where the folder should be');
  assert.equal(await blocked.run(), 1);
  assert.deepEqual([blocked.records()[0].ok, blocked.records()[0].entries, blocked.records()[0].file], [false, 4, null]);
});

test('--pin checks the export against keys already trusted; an unreadable pin file is a recorded failure', async (t) => {
  const fixture = makeFixture();
  const s = setup(t, { fixture });
  const pin = path.join(s.dir, 'pin.json');
  fs.writeFileSync(pin, JSON.stringify(fixture.keys));
  assert.equal(await s.run(['--pin', pin]), 0);
  fs.writeFileSync(pin, JSON.stringify({ keys: makeFixture().keys }));
  assert.equal(await s.run(['--pin', pin]), 1);
  assert.equal(await s.run(['--pin', path.join(s.dir, 'none.json')]), 1);
  assert.deepEqual(s.records().map((r) => r.ok), [true, false, false]);
  assert.match(s.records()[2].problems[0], /cannot read --pin/);
});

test('--service-config supplies the database url from its secrets block, and a missing config is recorded', async (t) => {
  const s = setup(t);
  const envFile = path.join(s.dir, 'sigil.env');
  fs.writeFileSync(envFile, 'SIGIL_DATABASE_URL=postgres://from-config@127.0.0.1/sigil\n');
  const config = path.join(s.dir, 'service.json');
  fs.writeFileSync(config, JSON.stringify({ version: 1, relay: { port: 8791 }, secrets: { env_files: [envFile], required: ['SOMETHING_ELSE'] } }));
  assert.equal(await s.run(['--service-config', config], { env: {} }), 0);
  assert.deepEqual(s.opened, ['postgres://from-config@127.0.0.1/sigil']);
  assert.equal(await s.run(['--service-config', path.join(s.dir, 'none.json')], { env: {} }), 1);
  assert.deepEqual(s.records().map((r) => r.ok), [true, false]);
});

test('a room id cannot steer the export out of --out-dir', async (t) => {
  const fixture = makeFixture();
  for (const entry of fixture.entries) entry.envelope.conversation_id = '../../room:x';
  const s = setup(t, { fixture });
  await runRoomArchive(['--room', '../../room:x', '--out-dir', s.outDir, '--record', s.record], s.deps);
  const [name, ...others] = fs.readdirSync(s.outDir);
  assert.deepEqual(others, []);
  assert.match(name, /^[A-Za-z0-9._@-]+-20261224T120000\.000Z-[a-f0-9-]+\.json$/);
});

test('--json prints the recorded line; bad usage exits 2 and records nothing', async (t) => {
  const s = setup(t);
  assert.equal(await s.run(['--json']), 0);
  assert.deepEqual(s.lines.map((l) => JSON.parse(l)), s.records());
  await assert.rejects(runRoomArchive(['--record', s.record], s.deps), (e) => e.exitCode === 2 && /--room/.test(e.message));
  await assert.rejects(s.run(['--nope']), (e) => e.exitCode === 2);
  assert.equal(s.records().length, 1);
});

test('a result that cannot be recorded is an error, never a silent pass', async (t) => {
  const s = setup(t);
  // The record path is a folder, so the append fails.
  await assert.rejects(runRoomArchive(['--room', 'room_test', '--out-dir', s.outDir, '--record', s.dir], s.deps), (e) => e.exitCode === undefined && /cannot record/.test(e.message));
});
