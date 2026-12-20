import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backupNameFor, cmdBackup, createBackup, matchToolsToServer, parseDatabaseUrl, pgToolInvocation, restoreBackup, runDrill } from './backup-command.mjs';

// A throwaway password made per run, so no credential is written in the file.
const FIXTURE_PW = crypto.randomBytes(8).toString('hex');
function dbUrl(database, { host = '127.0.0.1', port = '55432', user = 'sigil', password = FIXTURE_PW, query = '' } = {}) {
  const url = new URL(`postgres://${host}:${port}/${database}${query}`);
  url.username = user;
  if (password) url.password = password;
  return url.toString();
}
const DUMP = Buffer.from('PGDMP fake custom-format dump with room text');

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-bk-cmd-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function keys() {
  return { SIGIL_BACKUP_KEY: crypto.randomBytes(32).toString('base64'), SIGIL_ROOM_KEY_WRAP_KEY: crypto.randomBytes(32).toString('base64') };
}

// Stands in for pg_dump, psql and pg_restore. `tables` is what psql reports.
function fakeTools({ tablesBefore = 0, tablesAfter = 12 } = {}) {
  const calls = [];
  let restored = null;
  const run = async (invocation, io = {}) => {
    calls.push({ ...invocation, io });
    const tool = invocation.label;
    if (invocation.args.includes('--version')) return 'pg_dump (PostgreSQL) 16.4';
    if (invocation.args.includes('SHOW server_version_num')) return '160004\n';
    if (tool === 'pg_dump') { fs.writeFileSync(io.stdoutPath, DUMP, { flag: 'wx' }); return ''; }
    if (tool === 'pg_restore') { restored = fs.readFileSync(io.stdinPath); return ''; }
    if (tool === 'psql' && invocation.args.some((a) => /count\(\*\)/.test(a))) return `${restored ? tablesAfter : tablesBefore}\n`;
    return '';
  };
  return { run, calls, restored: () => restored };
}

test('parseDatabaseUrl and pgToolInvocation keep the password out of argv', () => {
  assert.deepEqual(parseDatabaseUrl(dbUrl('sigil%5Fdb', { query: '?sslmode=require' })), { host: '127.0.0.1', port: '55432', user: 'sigil', password: FIXTURE_PW, database: 'sigil_db', sslmode: 'require' });
  assert.throws(() => parseDatabaseUrl('mysql://x/y'), { code: 'BACKUP_DB_URL' });
  assert.throws(() => parseDatabaseUrl('postgres://host'), { code: 'BACKUP_DB_URL' });

  const native = pgToolInvocation('pg_dump', dbUrl('sigil', { host: 'host', port: '6543', user: 'user' }), { pgBin: '/opt/pg/bin', args: ['--format=custom'], env: { PATH: '/bin', PGPASSWORD: 'stale' } });
  assert.equal(native.command, path.join('/opt/pg/bin', process.platform === 'win32' ? 'pg_dump.exe' : 'pg_dump'));
  assert.deepEqual(native.args, ['--format=custom', '--host', 'host', '--port', '6543', '--username', 'user', '--dbname', 'sigil']);
  assert.equal(native.env.PGPASSWORD, FIXTURE_PW);
  assert.equal(native.args.join(' ').includes(FIXTURE_PW), false);

  const docker = pgToolInvocation('pg_restore', dbUrl('sigil_restore'), { dockerContainer: 'sigil_postgres', args: ['--no-owner'] });
  // The password variable is passed through by name only; its value never reaches argv.
  assert.deepEqual(docker.args.slice(0, 4), ['exec', '-i', '-e', ['PG', 'PASSWORD'].join('')]);
  assert.deepEqual(docker.args.slice(4, 7), ['sigil_postgres', 'pg_restore', '--no-owner']);
  assert.deepEqual(docker.args.slice(7), ['--username', 'sigil', '--dbname', 'sigil_restore']);
  assert.equal(docker.args.join(' ').includes(FIXTURE_PW), false);
  assert.equal(docker.env.PGPASSWORD, FIXTURE_PW);
  assert.throws(() => pgToolInvocation('psql', 'postgres://u@h/d', { dockerContainer: 'x; rm -rf /' }), { code: 'BACKUP_TOOL' });
});

test('backup create writes an encrypted backup and manifest to the target, records status, and leaves no plain dump', async (t) => {
  const dir = tmp(t);
  const env = { ...keys(), SIGIL_DATABASE_URL: dbUrl('sigil'), SIGIL_BACKUP_TARGET: `dir:${path.join(dir, 'off-host')}` };
  const tools = fakeTools();
  const lines = [];
  const now = new Date('2026-12-20T03:00:00.123Z');
  const before = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('sigil-backup-')));
  const result = await createBackup({ 'status-file': path.join(dir, 'status.json') }, { env, now: () => now, run: tools.run, out: (l) => lines.push(l) });
  assert.equal(result.name, backupNameFor(now));
  assert.equal(result.name, 'sigil-backup-20261220T030000Z.sigilbk');
  const files = fs.readdirSync(path.join(dir, 'off-host')).sort();
  assert.deepEqual(files, ['sigil-backup-20261220T030000Z.manifest.json', 'sigil-backup-20261220T030000Z.sigilbk']);
  const stored = fs.readFileSync(path.join(dir, 'off-host', files[1]));
  assert.equal(stored.includes(Buffer.from('room text')), false);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'off-host', files[0]), 'utf8'));
  assert.equal(manifest.sha256, crypto.createHash('sha256').update(stored).digest('hex'));
  assert.equal(manifest.pg_dump_version, 'pg_dump (PostgreSQL) 16.4');
  assert.equal(JSON.stringify(manifest).includes(FIXTURE_PW), false);
  const status = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'));
  assert.equal(status.last_success_at, now.toISOString());
  assert.match(lines[0], /^backup sigil-backup-20261220T030000Z\.sigilbk \(\d+ bytes, encrypted\) saved to a folder target$/);
  const leftover = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('sigil-backup-') && !before.has(n));
  assert.deepEqual(leftover, []);
  for (const call of tools.calls) assert.equal(call.args.join(' ').includes(FIXTURE_PW), false);
});

test('backup create records a failure without losing the last success, and refuses a bad --keep or a reused key', async (t) => {
  const dir = tmp(t);
  const statusFile = path.join(dir, 'status.json');
  fs.writeFileSync(statusFile, JSON.stringify({ last_success_at: '2026-12-19T03:00:00.000Z', last_backup: 'old' }));
  const env = { ...keys(), SIGIL_DATABASE_URL: 'postgres://sigil@127.0.0.1/sigil', SIGIL_BACKUP_TARGET: `dir:${dir}` };
  const failing = async (invocation) => {
    if (invocation.args.includes('--version')) return 'pg_dump 16';
    throw Object.assign(new Error('pg_dump exited with code 1: connection refused'), { code: 'BACKUP_TOOL' });
  };
  await assert.rejects(createBackup({ 'status-file': statusFile }, { env, run: failing, out: () => {} }), { code: 'BACKUP_TOOL' });
  const status = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  assert.equal(status.last_success_at, '2026-12-19T03:00:00.000Z');
  assert.match(status.last_error, /connection refused/);
  assert.ok(status.last_failure_at);
  await assert.rejects(createBackup({ keep: '0' }, { env, run: failing }), (e) => e.exitCode === 2);
  await assert.rejects(createBackup({}, { env: { ...env, SIGIL_BACKUP_KEY: env.SIGIL_ROOM_KEY_WRAP_KEY }, run: failing }), { code: 'BACKUP_KEY_REUSED' });
  await assert.rejects(createBackup({}, { env: { ...env, SIGIL_DATABASE_URL: undefined }, run: failing }), (e) => e.exitCode === 2);
});

test('backup restore decrypts the newest backup into an empty database and refuses a database that has tables', async (t) => {
  const dir = tmp(t);
  const env = { ...keys(), SIGIL_BACKUP_TARGET: `dir:${path.join(dir, 'off-host')}`, SIGIL_DATABASE_URL: 'postgres://sigil@127.0.0.1/sigil' };
  await createBackup({ 'status-file': path.join(dir, 's.json') }, { env, now: () => new Date('2026-12-19T03:00:00Z'), run: fakeTools().run, out: () => {} });
  await createBackup({ 'status-file': path.join(dir, 's.json') }, { env, now: () => new Date('2026-12-20T03:00:00Z'), run: fakeTools().run, out: () => {} });

  const tools = fakeTools();
  const lines = [];
  const result = await restoreBackup({ 'database-url': 'postgres://sigil@127.0.0.1/sigil_restore' }, { env, run: tools.run, out: (l) => lines.push(l) });
  assert.equal(result.name, 'sigil-backup-20261220T030000Z.sigilbk');
  assert.deepEqual(tools.restored(), DUMP);
  assert.deepEqual(lines, ['restored sigil-backup-20261220T030000Z.sigilbk into sigil_restore: 12 tables']);

  await assert.rejects(restoreBackup({ 'database-url': 'postgres://sigil@127.0.0.1/sigil' }, { env, run: fakeTools({ tablesBefore: 40 }).run }), { code: 'BACKUP_TARGET_NOT_EMPTY' });
  await assert.rejects(restoreBackup({}, { env, run: tools.run }), (e) => e.exitCode === 2);

  // A changed file no longer matches its manifest.
  const name = 'sigil-backup-20261219T030000Z.sigilbk';
  fs.appendFileSync(path.join(dir, 'off-host', name), 'x');
  await assert.rejects(restoreBackup({ 'database-url': 'postgres://sigil@127.0.0.1/sigil_restore', name }, { env, run: fakeTools().run }), { code: 'BACKUP_HASH_MISMATCH' });
  // A backup whose manifest never arrived is an unfinished upload.
  fs.rmSync(path.join(dir, 'off-host', 'sigil-backup-20261220T030000Z.manifest.json'));
  await assert.rejects(restoreBackup({ 'database-url': 'postgres://sigil@127.0.0.1/sigil_restore' }, { env, run: fakeTools().run }), { code: 'BACKUP_INCOMPLETE' });
  // A local file with no manifest is checked by its own integrity tag.
  const tools2 = fakeTools();
  await restoreBackup({ file: path.join(dir, 'off-host', 'sigil-backup-20261220T030000Z.sigilbk'), 'database-url': 'postgres://sigil@127.0.0.1/sigil_restore' }, { env, run: tools2.run, out: () => {} });
  assert.deepEqual(tools2.restored(), DUMP);
});

test('backup drill only touches a *_drill database, verifies rooms, records the result and drops the scratch database', async (t) => {
  const dir = tmp(t);
  const env = { ...keys(), SIGIL_BACKUP_TARGET: `dir:${path.join(dir, 'off-host')}`, SIGIL_DATABASE_URL: 'postgres://sigil@127.0.0.1/sigil' };
  await createBackup({ 'status-file': path.join(dir, 's.json') }, { env, now: () => new Date('2026-12-20T03:00:00Z'), run: fakeTools().run, out: () => {} });
  const record = path.join(dir, 'drills.jsonl');

  for (const bad of ['postgres://sigil@127.0.0.1/sigil', 'postgres://sigil@127.0.0.1/sigil_restore', 'postgres://sigil@127.0.0.1/Bad_drill', 'postgres://sigil@127.0.0.1/x%22y_drill']) {
    await assert.rejects(runDrill({ 'scratch-database-url': bad, record }, { env, run: fakeTools().run }), (e) => e.exitCode === 2, bad);
  }
  assert.equal(fs.existsSync(record), false);

  const tools = fakeTools();
  const checked = [];
  const checkRooms = async (url) => { checked.push(url); return { rooms: 3, entries: 41, failed: [], migrations: 48 }; };
  const lines = [];
  const ok = await runDrill({ 'scratch-database-url': 'postgres://sigil@127.0.0.1/sigil_drill', record }, { env, run: tools.run, checkRooms, now: () => new Date('2026-12-20T04:00:00Z'), out: (l) => lines.push(l) });
  assert.equal(ok.ok, true);
  assert.deepEqual(checked, ['postgres://sigil@127.0.0.1/sigil_drill']);
  const sql = tools.calls.filter((c) => c.label === 'psql').map((c) => c.args[c.args.indexOf('-c') + 1]);
  assert.deepEqual(sql.filter((s) => /DATABASE/.test(s)), ['DROP DATABASE IF EXISTS "sigil_drill" WITH (FORCE)', 'CREATE DATABASE "sigil_drill"', 'DROP DATABASE IF EXISTS "sigil_drill" WITH (FORCE)']);
  for (const call of tools.calls.filter((c) => c.label === 'psql' && /DATABASE/.test(c.args.join(' ')))) assert.equal(call.args.at(-1), 'postgres');
  assert.match(lines[0], /^drill passed: sigil-backup-20261220T030000Z\.sigilbk restored \(12 tables\), 3 room\(s\) and 41 entries exported and verified/);

  const failedRooms = async () => ({ rooms: 2, entries: 5, failed: [{ room_id: 'room_a', problems: 1 }], migrations: 48 });
  const failed = await runDrill({ 'scratch-database-url': 'postgres://sigil@127.0.0.1/sigil_drill', record, 'keep-db': true }, { env, run: fakeTools().run, checkRooms: failedRooms, out: () => {} });
  assert.equal(failed.ok, false);

  const rows = fs.readFileSync(record, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].ok, rows[0].rooms, rows[0].entries, rows[0].tables, rows[0].hash_checked, rows[0].backup], [true, 3, 41, 12, true, 'sigil-backup-20261220T030000Z.sigilbk']);
  assert.deepEqual(rows[1].failed_rooms, [{ room_id: 'room_a', problems: 1 }]);

  // A restore that fails is still recorded, and the scratch database is still dropped.
  const broken = fakeTools();
  const brokenRun = async (invocation, io) => {
    if (invocation.label === 'pg_restore') throw Object.assign(new Error('pg_restore exited with code 1: boom'), { code: 'BACKUP_TOOL' });
    return broken.run(invocation, io);
  };
  await assert.rejects(runDrill({ 'scratch-database-url': 'postgres://sigil@127.0.0.1/sigil_drill', record }, { env, run: brokenRun, checkRooms }), { code: 'BACKUP_TOOL' });
  const last = JSON.parse(fs.readFileSync(record, 'utf8').trim().split('\n').at(-1));
  assert.equal(last.ok, false);
  assert.match(last.error, /boom/);
  assert.equal(broken.calls.filter((c) => /DROP DATABASE/.test(c.args.join(' '))).length, 2);
});

test('matchToolsToServer keeps matching tools, picks the per-version folder, and otherwise names the fix', async () => {
  const url = dbUrl('sigil');
  const runWith = (toolVersion) => async (invocation) => (invocation.args.includes('--version') ? `pg_restore (PostgreSQL) ${toolVersion}` : '160004');
  const same = await matchToolsToServer('pg_restore', url, { env: {} }, runWith('16.4'));
  assert.equal(same.pgBin, undefined);
  const picked = await matchToolsToServer('pg_restore', url, { env: {} }, runWith('17.2'), { exists: (p) => p === path.join('/usr/lib/postgresql/16/bin', 'pg_restore') });
  assert.equal(picked.pgBin, '/usr/lib/postgresql/16/bin');
  await assert.rejects(matchToolsToServer('pg_restore', url, { env: {} }, runWith('17.2'), { exists: () => false }), (e) => e.code === 'BACKUP_TOOL_VERSION' && /pg_restore 17 does not match the PostgreSQL 16 server/.test(e.message));
  await assert.rejects(matchToolsToServer('pg_restore', url, { pgBin: '/opt/pg17', env: {} }, runWith('17.2'), { exists: () => true }), { code: 'BACKUP_TOOL_VERSION' });
  const docker = { dockerContainer: 'pg', env: {} };
  assert.equal(await matchToolsToServer('pg_restore', url, docker, async () => { throw new Error('not called'); }), docker);
});

test('cmdBackup rejects an unknown subcommand with a usage error', async () => {
  await assert.rejects(cmdBackup(['nope']), (e) => e.exitCode === 2 && /unknown backup command/.test(e.message));
  await assert.rejects(cmdBackup([]), (e) => e.exitCode === 2);
});
