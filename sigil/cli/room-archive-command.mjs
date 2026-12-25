// Issue #433: `sigil room archive`, meant to run weekly from the host's
// scheduler. It exports one room to a new dated file, reads that file back and
// verifies it offline, and appends one JSON line with the outcome to a record.
//
// Every run that names a room is recorded, including runs that could not load
// their config, reach the database or write the export: a week with no working
// archive must count against the pass rate, not vanish from it.
//
// Exports hold plaintext room content. The defaults stay under the gitignored
// .sigil folder and files are written owner-only; the record holds entry
// numbers and message ids, never message text.
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadServiceConfigFile } from './service-config.mjs';
import { loadServiceSecrets } from './service-runner.mjs';
import { exportRoomTranscript } from './transcript-commands.mjs';
import { formatProblem, verifyTranscript } from '../contracts/v1/transcript-verify.mjs';
import { writeFileAtomicSync } from '../relay/v1/atomic-write.mjs';

export const DEFAULT_ARCHIVE_DIR = path.join('.sigil', 'room-archives');
export const DEFAULT_ROOM_VERIFY_RECORD = path.join('.sigil', 'room-verify.jsonl');
export const ROOM_ARCHIVE_USAGE = `usage: sigil room archive --room <room_id> [--out-dir ${DEFAULT_ARCHIVE_DIR}] [--pin <keys.json>]
  [--service-config path] [--database-url url] [--record ${DEFAULT_ROOM_VERIFY_RECORD}] [--json]
Exit 0: exported and verified. Exit 1: the export or its verification failed. Exit 2: usage.`;

function usageError(message) {
  return Object.assign(new Error(`${message}\n${ROOM_ARCHIVE_USAGE}`), { exitCode: 2 });
}

function describeError(error) {
  if (error.archiveProblem) return error.archiveProblem;
  return /^[A-Z0-9_]+$/.test(error.code ?? '') ? error.code : 'unexpected error';
}

function archiveError(archiveProblem) {
  return Object.assign(new Error(archiveProblem), { archiveProblem });
}

function readPinnedKeys(file) {
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const keys = Array.isArray(doc) ? doc : doc.keys;
    if (!Array.isArray(keys)) throw new Error('expected an array of keys or a transcript with a keys array');
    return keys;
  } catch {
    throw archiveError('cannot read --pin as a key list');
  }
}

function archiveNameFor(roomId, at) {
  const room = roomId.replace(/[^A-Za-z0-9._@-]/g, '_');
  return `${room}-${at.toISOString().replace(/[-:]/g, '')}-${randomUUID()}.json`;
}

async function defaultOpenRepository(databaseUrl) {
  const { PostgresRepository } = await import('../relay/v1/postgres-repository.mjs');
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 10_000 });
  pool.on('error', () => { /* a lost connection fails the next query, which is recorded */ });
  return { repository: new PostgresRepository({ pool }), close: () => pool.end() };
}

/** Fills in `record` as it goes, so a failure part way keeps what was already known. */
async function archiveRoom(values, record, { env, at, openRepository }) {
  if (values['service-config']) {
    try {
      const config = loadServiceConfigFile(values['service-config']);
      if (config.secrets) loadServiceSecrets({ ...config.secrets, required: [] }, { env });
    } catch (error) {
      throw archiveError(`cannot load --service-config (${describeError(error)})`);
    }
  }
  const databaseUrl = values['database-url'] ?? env.SIGIL_DATABASE_URL;
  if (!databaseUrl) throw archiveError('needs --database-url or SIGIL_DATABASE_URL');
  const pinnedKeys = values.pin ? readPinnedKeys(values.pin) : [];

  const db = await openRepository(databaseUrl);
  let transcript;
  try {
    transcript = await exportRoomTranscript(db.repository, values.room, { now: at });
  } finally {
    await db.close().catch(() => {});
  }
  record.entries = transcript.count;
  // An unknown room id exports as an empty transcript, and an empty transcript verifies.
  if (transcript.count === 0) throw archiveError('room has no entries, or does not exist');

  const file = path.join(values['out-dir'] ?? DEFAULT_ARCHIVE_DIR, archiveNameFor(values.room, at));
  writeFileAtomicSync(file, `${JSON.stringify(transcript, null, 2)}\n`, { mode: 0o600 });
  record.file = file;
  // Verify what is on disk, not what was in memory.
  const result = await verifyTranscript(JSON.parse(fs.readFileSync(file, 'utf8')), { pinnedKeys });
  record.problems = result.problems.map(formatProblem);
  record.ok = result.ok;
}

/** `sigil room archive`. `openRepository(databaseUrl)` returns { repository, close }. Resolves to the exit code. */
export async function runRoomArchive(argv, { env = process.env, now = () => new Date(), openRepository = defaultOpenRepository, out = console.log } = {}) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        room: { type: 'string' },
        'out-dir': { type: 'string' },
        pin: { type: 'string' },
        'service-config': { type: 'string' },
        'database-url': { type: 'string' },
        record: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    }));
  } catch (error) {
    throw usageError(error.message);
  }
  if (!values.room) throw usageError('missing --room');

  const at = now();
  const record = { at: at.toISOString(), room_id: values.room, ok: false, entries: 0, problems: [], file: null };
  try {
    await archiveRoom(values, record, { env, at, openRepository });
  } catch (error) {
    record.problems = [`archive failed: ${describeError(error)}`];
  }

  const recordPath = values.record ?? DEFAULT_ROOM_VERIFY_RECORD;
  try {
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    fs.appendFileSync(recordPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch (error) {
    throw new Error(`cannot record the result in ${recordPath}: ${error.message}`);
  }

  if (values.json) out(JSON.stringify(record));
  else if (record.ok) out(`archived and verified ${record.entries} entries from room ${record.room_id} to ${record.file}`);
  else {
    out(`FAILED: ${record.problems.length} problem(s) archiving room ${record.room_id}${record.file ? ` to ${record.file}` : ''}`);
    for (const problem of record.problems) out(problem);
  }
  return record.ok ? 0 : 1;
}
