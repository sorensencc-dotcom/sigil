// Issue #435: `sigil backup create|list|restore|drill`.
//
// create   pg_dump (custom format) -> encrypt -> copy to the target -> prune.
//          The plain dump only ever exists in a private temp folder that is
//          removed on every exit path. The manifest is written last, so a
//          backup without a manifest is an unfinished upload.
// restore  newest (or named) backup from the target, or a local file -> check
//          its manifest hash -> decrypt -> pg_restore into an EMPTY database.
// drill    restore into a scratch database whose name ends in _drill, export
//          every room and verify each transcript offline, append one JSON line
//          to the drill record, then drop the scratch database.
//
// Database tools run either from this machine (pg_dump/pg_restore/psql on PATH
// or in --pg-bin) or inside the Postgres container (--docker-container), which
// keeps the tool version equal to the server's. Passwords go through
// PGPASSWORD, never argv.
import crypto from 'node:crypto';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { DEFAULT_BACKUP_KEY_ENV, DEFAULT_WRAP_KEY_ENVS, decryptFile, encryptFile, loadBackupKey, openJson, sealJson, sha256File } from './backup-crypto.mjs';
import { createBackupTarget, manifestNameFor } from './backup-target.mjs';
import { loadServiceConfigFile } from './service-config.mjs';
import { loadServiceSecrets } from './service-runner.mjs';
import { canonicalJson } from '../relay/v1/jcs.mjs';
import { writeFileAtomicSync } from '../relay/v1/atomic-write.mjs';

export const BACKUP_USAGE = `usage:
  sigil backup create [--target dir:<path>|s3] [--database-url url] [--key ref] [--keep N] [--status-file path] [tool options]
  sigil backup list [--target dir:<path>|s3]
  sigil backup restore (--file path | [--target spec] [--name file]) --database-url <empty database> [--key ref] [tool options]
  sigil backup drill [--target spec] [--name file] --scratch-database-url <url ending in _drill> [--record path] [--keep-db] [--key ref] [tool options]
tool options: --service-config path (load its secrets block first) | --pg-bin dir | --docker-container name
defaults: --target from SIGIL_BACKUP_TARGET, --key SIGIL_BACKUP_KEY, --database-url SIGIL_DATABASE_URL,
          --scratch-database-url SIGIL_BACKUP_DRILL_DATABASE_URL, --docker-container SIGIL_BACKUP_DOCKER_CONTAINER, --pg-bin SIGIL_PG_BIN`;

export const DEFAULT_KEEP = 14;
export const DEFAULT_STATUS_FILE = path.join('.sigil', 'backup-status.json');
export const DEFAULT_DRILL_RECORD = path.join('.sigil', 'backup-drills.jsonl');
const SAFE_DB_NAME = /^[a-z0-9_]{1,63}$/;
const STDERR_TAIL = 2000;

function usageError(message) {
  return Object.assign(new Error(`${message}\n${BACKUP_USAGE}`), { exitCode: 2 });
}

function backupError(message, code) {
  return Object.assign(new Error(message), { code });
}

export function parseDatabaseUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { throw backupError('database url is not a valid postgres:// url', 'BACKUP_DB_URL'); }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) throw backupError('database url must start with postgres://', 'BACKUP_DB_URL');
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!database) throw backupError('database url names no database', 'BACKUP_DB_URL');
  return {
    host: parsed.hostname.replace(/^\[|\]$/g, '') || 'localhost',
    port: parsed.port || '5432',
    user: decodeURIComponent(parsed.username) || undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    database,
    sslmode: parsed.searchParams.get('sslmode') ?? undefined,
  };
}

/**
 * Builds one Postgres client tool call. Native mode connects over TCP with the
 * url's host and port; docker mode runs the tool inside the container over its
 * local socket, so only the user and database name are used.
 */
export function pgToolInvocation(tool, databaseUrl, { pgBin, dockerContainer, args = [], database, env = process.env } = {}) {
  const db = parseDatabaseUrl(databaseUrl);
  const dbName = database ?? db.database;
  const childEnv = { ...env };
  delete childEnv.PGPASSWORD;
  if (db.password) childEnv.PGPASSWORD = db.password;
  const who = [...(db.user ? ['--username', db.user] : []), '--dbname', dbName];
  if (dockerContainer) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(dockerContainer)) throw backupError('docker container name has unexpected characters', 'BACKUP_TOOL');
    return {
      label: tool,
      command: 'docker',
      args: ['exec', '-i', ...(db.password ? ['-e', 'PGPASSWORD'] : []), dockerContainer, tool, ...args, ...who],
      env: childEnv,
    };
  }
  if (db.sslmode) childEnv.PGSSLMODE = db.sslmode;
  const exe = pgBin ? path.join(pgBin, process.platform === 'win32' ? `${tool}.exe` : tool) : tool;
  return { label: tool, command: exe, args: [...args, '--host', db.host, '--port', db.port, ...who], env: childEnv };
}

/** The tool's own --version line, from the same place the backup runs it. */
export function pgToolVersionInvocation(tool, { pgBin, dockerContainer, env = process.env } = {}) {
  if (dockerContainer) return { label: tool, command: 'docker', args: ['exec', dockerContainer, tool, '--version'], env };
  const exe = pgBin ? path.join(pgBin, process.platform === 'win32' ? `${tool}.exe` : tool) : tool;
  return { label: tool, command: exe, args: ['--version'], env };
}

const majorOf = (text) => {
  const match = /(\d+)(?:\.\d+)?/.exec(String(text));
  return match ? Number(match[1]) : null;
};

/**
 * Native mode only: pg_dump and pg_restore should be the server's major
 * version. A newer pg_restore writes settings an older server rejects (for
 * example pg_restore 17 sends transaction_timeout to a 16 server), and an
 * older pg_dump refuses a newer server. When the tool on PATH differs and
 * --pg-bin is unset, use the Debian/Ubuntu per-version folder if it exists;
 * otherwise stop with the fix. Docker mode already runs the server's own tools.
 */
export async function matchToolsToServer(tool, databaseUrl, tools, run, { exists = fs.existsSync } = {}) {
  if (tools.dockerContainer) return tools;
  const serverNum = Number.parseInt(String(await run(pgToolInvocation('psql', databaseUrl, { ...tools, database: parseDatabaseUrl(databaseUrl).database, args: ['-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', 'SHOW server_version_num'] }))).trim(), 10);
  if (!Number.isInteger(serverNum)) return tools;
  const server = Math.floor(serverNum / 10000);
  const toolMajor = majorOf(await run(pgToolVersionInvocation(tool, tools)));
  if (toolMajor === server) return tools;
  const versionDir = `/usr/lib/postgresql/${server}/bin`;
  if (!tools.pgBin && exists(path.join(versionDir, tool))) return { ...tools, pgBin: versionDir };
  throw backupError(`${tool} ${toolMajor ?? '(unknown version)'} does not match the PostgreSQL ${server} server; pass --pg-bin with version ${server} tools, or --docker-container to use the server's own`, 'BACKUP_TOOL_VERSION');
}

/** Runs one tool. stdin/stdout may be file paths. Resolves with captured stdout when none is given. */
export function runTool({ label, command, args, env }, { stdinPath, stdoutPath } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      reject(backupError(`could not start ${command}: ${error.message}`, 'BACKUP_TOOL'));
      return;
    }
    let stderr = '';
    let stdout = '';
    const work = [];
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-STDERR_TAIL); });
    if (stdoutPath) work.push(pipeline(child.stdout, fs.createWriteStream(stdoutPath, { flags: 'wx', mode: 0o600 })));
    else child.stdout.on('data', (chunk) => { stdout += chunk; });
    if (stdinPath) work.push(pipeline(fs.createReadStream(stdinPath), child.stdin));
    else child.stdin.end();
    child.on('error', (error) => reject(backupError(`could not start ${path.basename(command)}: ${error.message}`, 'BACKUP_TOOL')));
    child.on('close', async (code) => {
      try { await Promise.all(work); } catch (error) { if (code === 0) { reject(error); return; } }
      if (code === 0) resolve(stdout);
      else reject(backupError(`${label ?? path.basename(command)} exited with code ${code}: ${stderr.trim().split('\n').slice(-3).join(' | ')}`, 'BACKUP_TOOL'));
    });
  });
}

export function backupNameFor(now) {
  return `sigil-backup-${now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')}.sigilbk`;
}

function readOptions(argv, extra = {}) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        'service-config': { type: 'string' },
        target: { type: 'string' },
        key: { type: 'string' },
        'database-url': { type: 'string' },
        'pg-bin': { type: 'string' },
        'docker-container': { type: 'string' },
        json: { type: 'boolean', default: false },
        ...extra,
      },
    }).values;
  } catch (error) {
    throw usageError(error.message);
  }
}

/** Loads a service config's secrets block (without its `required` list) and returns the wrap-key variable names it uses. */
export function prepareEnvironment(values, { env = process.env, loadConfig = loadServiceConfigFile, loadSecrets = loadServiceSecrets } = {}) {
  const wrapKeyRefs = [...DEFAULT_WRAP_KEY_ENVS];
  if (values['service-config']) {
    const config = loadConfig(values['service-config']);
    if (config.secrets) loadSecrets({ ...config.secrets, required: [] }, { env });
    for (const ref of [config.relay?.secrets?.room_key_wrap_key_env, config.relay?.secrets?.room_bot_key_wrap_key_env]) {
      if (ref && !wrapKeyRefs.includes(ref)) wrapKeyRefs.push(ref);
    }
  }
  return {
    target: values.target ?? env.SIGIL_BACKUP_TARGET,
    keyRef: values.key ?? env.SIGIL_BACKUP_KEY_REF ?? DEFAULT_BACKUP_KEY_ENV,
    wrapKeyRefs,
    databaseUrl: values['database-url'] ?? env.SIGIL_DATABASE_URL,
    tools: { pgBin: values['pg-bin'] ?? env.SIGIL_PG_BIN, dockerContainer: values['docker-container'] ?? env.SIGIL_BACKUP_DOCKER_CONTAINER, env },
  };
}

async function withWorkDir(fn) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sigil-backup-'));
  try {
    return await fn(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  writeFileAtomicSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

// Ties a recorded room check to one backup file.
const roomCheckContext = (manifest) => `sigil-backup room_check v1\n${manifest.file}\n${manifest.sha256}`;

// One scheduled run a day, so a short database outage must not cost the night.
const RETRY_DELAYS_MS = [120_000, 600_000];
const DROPPED_CONNECTION = /server closed the connection|server terminated abnormally|connection to server .* failed|could not connect|connection refused|connection reset|connection terminated|timeout expired/i;
const NOT_TRANSIENT = /authentication failed|does not exist|no pg_hba/i;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export async function createBackup(values, { env = process.env, now = () => new Date(), run = runTool, makeTarget = createBackupTarget, withRoomSnapshot = withLiveRoomSnapshot, out = console.log, wait = sleep } = {}) {
  const ctx = prepareEnvironment(values, { env });
  if (!ctx.databaseUrl) throw usageError('backup create needs --database-url or SIGIL_DATABASE_URL');
  const keep = values.keep === undefined ? DEFAULT_KEEP : Number(values.keep);
  if (!Number.isInteger(keep) || keep < 1) throw usageError('--keep must be a whole number of at least 1');
  const statusFile = values['status-file'] ?? DEFAULT_STATUS_FILE;
  const target = makeTarget(ctx.target, { env });
  const key = loadBackupKey(ctx.keyRef, { env, wrapKeyRefs: ctx.wrapKeyRefs });
  const started = now();
  try {
    const attempt = () => withWorkDir(async (dir) => {
      const name = backupNameFor(started);
      const plain = path.join(dir, 'plain.dump');
      const encrypted = path.join(dir, name);
      const tools = await matchToolsToServer('pg_dump', ctx.databaseUrl, ctx.tools, run);
      const version = String(await run(pgToolVersionInvocation('pg_dump', tools))).trim();
      // The room check and the dump read one snapshot, so a message sent in
      // between cannot make a good backup look different from the live rooms.
      const live = await withRoomSnapshot(ctx.databaseUrl, { now: started }, async (check) => {
        const args = ['--format=custom', '--no-password', ...(check.snapshot ? [`--snapshot=${check.snapshot}`] : [])];
        await run(pgToolInvocation('pg_dump', ctx.databaseUrl, { ...tools, args }), { stdoutPath: plain });
        return check;
      });
      const plainBytes = (await fs.promises.stat(plain)).size;
      if (plainBytes === 0) throw backupError('pg_dump wrote nothing', 'BACKUP_EMPTY');
      await encryptFile(plain, encrypted, key);
      await fs.promises.rm(plain, { force: true });
      const bytes = (await fs.promises.stat(encrypted)).size;
      const manifest = {
        format: 'sigil-backup',
        version: 1,
        file: name,
        created_at: started.toISOString(),
        bytes,
        sha256: await sha256File(encrypted),
        cipher: 'aes-256-gcm',
        key_ref: ctx.keyRef,
        dump_format: 'pg_dump custom',
        pg_dump_version: version,
      };
      // Encrypted because the manifest is stored in the clear and this names rooms.
      if (live.rooms) manifest.room_check = sealJson(live.rooms, key, roomCheckContext(manifest));
      const manifestPath = path.join(dir, manifestNameFor(name));
      fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
      await target.put(encrypted, name);
      await target.put(manifestPath, manifestNameFor(name));
      const pruned = await target.prune(keep);
      const problems = live.rooms ? live.rooms.reduce((sum, room) => sum + room.problems.length, 0) : null;
      return { name, bytes, pruned, problems, roomCheckError: live.rooms ? null : String(live.error?.message ?? 'unknown error').slice(0, 300) };
    });
    let result;
    let lastRetryError = null;
    let retries = 0;
    while (!result) {
      try {
        result = await attempt();
      } catch (error) {
        const delay = RETRY_DELAYS_MS[retries];
        if (delay === undefined || error.code !== 'BACKUP_TOOL' || !DROPPED_CONNECTION.test(error.message) || NOT_TRANSIENT.test(error.message)) throw error;
        retries += 1;
        lastRetryError = String(error.message).slice(0, 300);
        console.error(`backup: ${error.message.slice(0, 200)}; retrying in ${delay / 1000}s`);
        await wait(delay);
      }
    }
    const roomNote = result.roomCheckError ? `; live rooms were not checked: ${result.roomCheckError}` : result.problems ? `; ${result.problems} room entry problem(s) already in the live database` : '';
    // A recovered drop is kept in the status so it stays visible after the
    // console output is gone (the scheduled task keeps none).
    const status = { last_success_at: started.toISOString(), last_backup: result.name, bytes: result.bytes, target: target.kind, ...(retries ? { retries, last_retry_error: lastRetryError } : {}) };
    writeJsonAtomic(statusFile, status);
    const retryNote = retries ? `; the database connection dropped ${retries} time(s) first: ${lastRetryError}` : '';
    out(values.json ? JSON.stringify({ code: 'BACKUP_OK', ...status, retries, pruned: result.pruned.length, live_room_problems: result.problems, room_check_error: result.roomCheckError }) : `backup ${result.name} (${result.bytes} bytes, encrypted) saved to ${target.describe()}${result.pruned.length ? `; removed ${result.pruned.length} older backup(s)` : ''}${roomNote}${retryNote}`);
    return { ...result, retries };
  } catch (error) {
    let previous = {};
    try { previous = JSON.parse(fs.readFileSync(statusFile, 'utf8')); } catch { /* first run */ }
    writeJsonAtomic(statusFile, { ...previous, last_failure_at: started.toISOString(), last_error: String(error.message).slice(0, 300) });
    throw error;
  }
}

async function pickBackup(target, name) {
  const names = await target.list();
  if (name) {
    if (!names.includes(name)) throw backupError(`backup ${name} is not in ${target.describe()}`, 'BACKUP_NOT_FOUND');
    return name;
  }
  if (!names.length) throw backupError(`no backups in ${target.describe()}`, 'BACKUP_NOT_FOUND');
  return names[names.length - 1];
}

/** Fetches a backup into `dir`, checks it against its manifest, and returns the encrypted path and manifest. */
async function fetchBackup(values, ctx, dir, { makeTarget = createBackupTarget, env }) {
  if (values.file) {
    const manifestPath = values.file.replace(/\.sigilbk$/, '.manifest.json');
    let manifest = null;
    try { manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8')); } catch { /* checked by GCM tag alone */ }
    if (manifest && manifest.sha256 !== await sha256File(values.file)) throw backupError(`${values.file} does not match its manifest`, 'BACKUP_HASH_MISMATCH');
    return { encrypted: values.file, manifest, name: path.basename(values.file) };
  }
  const target = makeTarget(ctx.target, { env });
  const name = await pickBackup(target, values.name);
  let manifest;
  try { manifest = JSON.parse(await target.readText(manifestNameFor(name))); } catch {
    throw backupError(`backup ${name} has no manifest; its upload did not finish`, 'BACKUP_INCOMPLETE');
  }
  const encrypted = path.join(dir, name);
  await target.get(name, encrypted);
  if (manifest.sha256 !== await sha256File(encrypted)) throw backupError(`backup ${name} does not match its manifest`, 'BACKUP_HASH_MISMATCH');
  return { encrypted, manifest, name };
}

async function countTables(databaseUrl, tools, run) {
  const outText = await run(pgToolInvocation('psql', databaseUrl, { ...tools, args: ['-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', "SELECT count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')"] }));
  const count = Number.parseInt(String(outText).trim(), 10);
  if (!Number.isInteger(count)) throw backupError('could not count tables in the target database', 'BACKUP_TOOL');
  return count;
}

async function restoreInto(encrypted, databaseUrl, { key, tools, run, dir }) {
  const tables = await countTables(databaseUrl, tools, run);
  if (tables > 0) throw backupError(`refusing to restore: database ${parseDatabaseUrl(databaseUrl).database} already has ${tables} table(s); restore only into an empty database`, 'BACKUP_TARGET_NOT_EMPTY');
  const restoreTools = await matchToolsToServer('pg_restore', databaseUrl, tools, run);
  const plain = path.join(dir, 'restore.dump');
  await decryptFile(encrypted, plain, key);
  try {
    await run(pgToolInvocation('pg_restore', databaseUrl, { ...restoreTools, args: ['--no-owner', '--no-privileges', '--exit-on-error', '--no-password'] }), { stdinPath: plain });
  } finally {
    await fs.promises.rm(plain, { force: true });
  }
  return countTables(databaseUrl, tools, run);
}

export async function restoreBackup(values, { env = process.env, run = runTool, makeTarget = createBackupTarget, out = console.log } = {}) {
  const ctx = prepareEnvironment(values, { env });
  if (!values['database-url']) throw usageError('backup restore needs --database-url for the empty database to restore into (SIGIL_DATABASE_URL is not used here)');
  const key = loadBackupKey(ctx.keyRef, { env, wrapKeyRefs: ctx.wrapKeyRefs });
  return withWorkDir(async (dir) => {
    const fetched = await fetchBackup(values, ctx, dir, { makeTarget, env });
    const tables = await restoreInto(fetched.encrypted, values['database-url'], { key, tools: ctx.tools, run, dir });
    out(values.json ? JSON.stringify({ code: 'RESTORE_OK', backup: fetched.name, tables }) : `restored ${fetched.name} into ${parseDatabaseUrl(values['database-url']).database}: ${tables} tables`);
    return { name: fetched.name, tables };
  });
}

async function recreateDrillDatabase(scratchUrl, tools, run) {
  const { database } = parseDatabaseUrl(scratchUrl);
  const call = (sql) => run(pgToolInvocation('psql', scratchUrl, { ...tools, database: 'postgres', args: ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c', sql] }));
  await call(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  await call(`CREATE DATABASE "${database}"`);
  return () => call(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
}

/** Exports every room through `client` and verifies each transcript offline. */
async function inspectRooms(client, now) {
  const { PostgresRepository } = await import('../relay/v1/postgres-repository.mjs');
  const { exportRoomTranscript } = await import('./transcript-commands.mjs');
  const { verifyTranscript } = await import('../contracts/v1/transcript-verify.mjs');
  const repository = new PostgresRepository({ pool: client });
  const ids = (await client.query('SELECT conversation_id FROM rooms ORDER BY created_at, conversation_id')).rows.map((r) => r.conversation_id);
  const rooms = [];
  for (const roomId of ids) {
    const transcript = await exportRoomTranscript(repository, roomId, { now });
    const { problems } = await verifyTranscript(transcript);
    rooms.push({
      room_id: roomId,
      entries: transcript.count,
      digest: crypto.createHash('sha256').update(canonicalJson({ keys: transcript.keys, entries: transcript.entries })).digest('hex'),
      problems: problems.map(({ room_seq, message_id, code }) => ({ room_seq, message_id, code })),
    });
  }
  return rooms;
}

/**
 * Checks the live rooms and calls `fn({ snapshot, rooms, error })` once while the
 * read-only transaction that exported `snapshot` is still open. A check that
 * cannot run gives null values and an error: it must never cost a backup.
 */
export async function withLiveRoomSnapshot(databaseUrl, { now = new Date() } = {}, fn) {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 });
  client.on('error', () => { /* a lost connection fails the next query or the dump */ });
  try {
    let check;
    try {
      await client.connect();
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const snapshot = (await client.query('SELECT pg_export_snapshot() AS id')).rows[0].id;
      check = { snapshot, rooms: await inspectRooms(client, now), error: null };
    } catch (error) {
      check = { snapshot: null, rooms: null, error };
    }
    return await fn(check);
  } finally {
    await client.end().catch(() => {});
  }
}

/** Compares restored rooms with the state recorded at backup time. `known` counts problems the live rooms already had. */
export function compareRooms(expected, actual) {
  const failed = [];
  const restored = new Map(actual.map((room) => [room.room_id, room]));
  for (const live of expected) {
    const room = restored.get(live.room_id);
    restored.delete(live.room_id);
    const reason = !room ? 'room is missing'
      : room.entries !== live.entries || room.digest !== live.digest ? 'entries differ from the live database'
        : canonicalJson(room.problems) !== canonicalJson(live.problems) ? 'verification problems differ from the live database'
          : null;
    if (reason) failed.push({ room_id: live.room_id, problems: room?.problems.length ?? 0, reason });
  }
  for (const room of restored.values()) failed.push({ room_id: room.room_id, problems: room.problems.length, reason: 'room was not in the live database' });
  return { failed, known: expected.reduce((sum, room) => sum + room.problems.length, 0) };
}

/** Default room check for the restored database. */
export async function verifyRestoredRooms(databaseUrl, { now = new Date() } = {}) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  try {
    const details = await inspectRooms(pool, now);
    let migrations = null;
    try { migrations = Number((await pool.query('SELECT count(*)::int AS n FROM _sigil_schema_migrations')).rows[0].n); } catch { /* older schema */ }
    const failed = details.filter((room) => room.problems.length).map((room) => ({ room_id: room.room_id, problems: room.problems.length }));
    return { rooms: details.length, entries: details.reduce((sum, room) => sum + room.entries, 0), failed, migrations, details };
  } finally {
    await pool.end();
  }
}

export async function runDrill(values, { env = process.env, now = () => new Date(), run = runTool, makeTarget = createBackupTarget, checkRooms = verifyRestoredRooms, out = console.log } = {}) {
  const ctx = prepareEnvironment(values, { env });
  const scratchUrl = values['scratch-database-url'] ?? env.SIGIL_BACKUP_DRILL_DATABASE_URL;
  if (!scratchUrl) throw usageError('backup drill needs --scratch-database-url or SIGIL_BACKUP_DRILL_DATABASE_URL');
  const { database } = parseDatabaseUrl(scratchUrl);
  if (!SAFE_DB_NAME.test(database) || !database.endsWith('_drill')) {
    throw usageError(`the drill drops and recreates its scratch database, so its name must end in _drill and use only a-z, 0-9 and _ (got "${database}")`);
  }
  if (ctx.databaseUrl && parseDatabaseUrl(ctx.databaseUrl).database === database) throw usageError('the scratch database must not be the live database');
  const key = loadBackupKey(ctx.keyRef, { env, wrapKeyRefs: ctx.wrapKeyRefs });
  const recordPath = values.record ?? DEFAULT_DRILL_RECORD;
  const started = now();
  const record = { drill_at: started.toISOString(), ok: false };
  try {
    await withWorkDir(async (dir) => {
      const fetched = await fetchBackup(values, ctx, dir, { makeTarget, env });
      record.backup = fetched.name;
      record.backup_created_at = fetched.manifest?.created_at ?? null;
      record.hash_checked = Boolean(fetched.manifest);
      const live = fetched.manifest?.room_check === undefined ? null : openJson(fetched.manifest.room_check, key, roomCheckContext(fetched.manifest));
      record.compared_with_live = Boolean(live);
      const dropDrill = await recreateDrillDatabase(scratchUrl, ctx.tools, run);
      try {
        record.tables = await restoreInto(fetched.encrypted, scratchUrl, { key, tools: ctx.tools, run, dir });
        const rooms = await checkRooms(scratchUrl, { now: started });
        const compared = live ? compareRooms(live, rooms.details) : { failed: rooms.failed, known: 0 };
        Object.assign(record, { migrations: rooms.migrations, rooms: rooms.rooms, entries: rooms.entries, known_problems: compared.known, failed_rooms: compared.failed });
        record.ok = record.tables > 0 && compared.failed.length === 0;
      } finally {
        if (!values['keep-db']) await dropDrill();
      }
    });
  } catch (error) {
    record.error = String(error.message).slice(0, 300);
    throw error;
  } finally {
    record.duration_ms = now().getTime() - started.getTime();
    fs.mkdirSync(path.dirname(path.resolve(recordPath)), { recursive: true });
    fs.appendFileSync(recordPath, `${JSON.stringify(record)}\n`);
  }
  if (values.json) out(JSON.stringify({ code: record.ok ? 'DRILL_OK' : 'DRILL_FAILED', ...record }));
  else if (record.ok) out(`drill passed: ${record.backup} restored (${record.tables} tables), ${record.rooms} room(s) and ${record.entries} entries exported and verified${record.compared_with_live ? ', matching the live database at backup time' : ''}${record.known_problems ? ` (${record.known_problems} known problem(s) that the live database also has)` : ''}; recorded in ${recordPath}`);
  else out(`drill FAILED: ${record.failed_rooms?.length ?? 0} room(s) did not ${record.compared_with_live ? 'match the live database at backup time' : 'verify'}${record.tables === 0 ? ', and the restore produced no tables' : ''}; recorded in ${recordPath}`);
  return record;
}

export async function listBackups(values, { env = process.env, makeTarget = createBackupTarget, out = console.log } = {}) {
  const ctx = prepareEnvironment(values, { env });
  const target = makeTarget(ctx.target, { env });
  const names = await target.list();
  if (values.json) out(JSON.stringify({ backups: names }));
  else if (!names.length) out(`no backups in ${target.describe()}`);
  else for (const name of names) out(name);
  return names;
}

export async function cmdBackup(argv, deps = {}) {
  const [sub, ...rest] = argv;
  if (sub === 'create') return createBackup(readOptions(rest, { keep: { type: 'string' }, 'status-file': { type: 'string' } }), deps);
  if (sub === 'list') return listBackups(readOptions(rest), deps);
  if (sub === 'restore') return restoreBackup(readOptions(rest, { file: { type: 'string' }, name: { type: 'string' } }), deps);
  if (sub === 'drill') {
    const record = await runDrill(readOptions(rest, { file: { type: 'string' }, name: { type: 'string' }, 'scratch-database-url': { type: 'string' }, record: { type: 'string' }, 'keep-db': { type: 'boolean', default: false } }), deps);
    if (!record.ok) process.exitCode = 1;
    return record;
  }
  throw usageError(sub ? `unknown backup command "${sub}"` : 'missing backup command');
}

