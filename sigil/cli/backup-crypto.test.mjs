import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BACKUP_MAGIC, decryptFile, encryptFile, loadBackupKey, openJson, sealJson, sha256File } from './backup-crypto.mjs';

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-bk-crypto-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('encrypt then decrypt returns the original bytes, and the file does not hold them in the clear', async (t) => {
  const dir = tmp(t);
  const key = crypto.randomBytes(32);
  const plain = path.join(dir, 'plain');
  const secretText = 'room secret message '.repeat(5000);
  fs.writeFileSync(plain, secretText);
  await encryptFile(plain, path.join(dir, 'enc'), key);
  const enc = fs.readFileSync(path.join(dir, 'enc'));
  assert.ok(enc.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC));
  assert.equal(enc.includes(Buffer.from('room secret message')), false);
  await decryptFile(path.join(dir, 'enc'), path.join(dir, 'out'), key);
  assert.equal(fs.readFileSync(path.join(dir, 'out'), 'utf8'), secretText);
  assert.equal(await sha256File(path.join(dir, 'enc')), crypto.createHash('sha256').update(enc).digest('hex'));
});

test('a wrong key or a changed byte fails the integrity check and leaves no output file', async (t) => {
  const dir = tmp(t);
  const key = crypto.randomBytes(32);
  fs.writeFileSync(path.join(dir, 'plain'), 'hello backup');
  await encryptFile(path.join(dir, 'plain'), path.join(dir, 'enc'), key);
  await assert.rejects(decryptFile(path.join(dir, 'enc'), path.join(dir, 'out1'), crypto.randomBytes(32)), { code: 'BACKUP_AUTH_FAILED' });
  assert.equal(fs.existsSync(path.join(dir, 'out1')), false);
  const bytes = fs.readFileSync(path.join(dir, 'enc'));
  bytes[25] ^= 1;
  fs.writeFileSync(path.join(dir, 'tampered'), bytes);
  await assert.rejects(decryptFile(path.join(dir, 'tampered'), path.join(dir, 'out2'), key), { code: 'BACKUP_AUTH_FAILED' });
  assert.equal(fs.existsSync(path.join(dir, 'out2')), false);
  fs.writeFileSync(path.join(dir, 'junk'), Buffer.alloc(64));
  await assert.rejects(decryptFile(path.join(dir, 'junk'), path.join(dir, 'out3'), key), { code: 'BACKUP_FORMAT' });
});

test('encryptFile refuses to overwrite an existing file', async (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'plain'), 'x');
  fs.writeFileSync(path.join(dir, 'enc'), 'already here');
  await assert.rejects(encryptFile(path.join(dir, 'plain'), path.join(dir, 'enc'), crypto.randomBytes(32)), { code: 'EEXIST' });
});

test('loadBackupKey reads a 32-byte key and refuses a missing, short or reused key', () => {
  const backup = crypto.randomBytes(32).toString('base64');
  const wrap = crypto.randomBytes(32).toString('base64');
  assert.equal(loadBackupKey('SIGIL_BACKUP_KEY', { env: { SIGIL_BACKUP_KEY: backup, SIGIL_ROOM_KEY_WRAP_KEY: wrap } }).length, 32);
  assert.throws(() => loadBackupKey('SIGIL_BACKUP_KEY', { env: {} }), { code: 'BACKUP_KEY_UNAVAILABLE' });
  assert.throws(() => loadBackupKey('SIGIL_BACKUP_KEY', { env: { SIGIL_BACKUP_KEY: 'c2hvcnQ=' } }), { code: 'BACKUP_KEY_INVALID' });
  assert.throws(() => loadBackupKey('SIGIL_BACKUP_KEY', { env: { SIGIL_BACKUP_KEY: wrap, SIGIL_ROOM_BOT_KEY_WRAP_KEY: wrap } }), { code: 'BACKUP_KEY_REUSED' });
  assert.throws(() => loadBackupKey('SIGIL_ROOM_KEY_WRAP_KEY', { env: { SIGIL_ROOM_KEY_WRAP_KEY: wrap } }), { code: 'BACKUP_KEY_REUSED' });
  // An unset or invalid wrap key is not a reason to refuse the backup key.
  assert.equal(loadBackupKey('SIGIL_BACKUP_KEY', { env: { SIGIL_BACKUP_KEY: backup, SIGIL_ROOM_KEY_WRAP_KEY: 'bad' } }).length, 32);
});

test('sealJson hides its value and opens only with the same key and context', () => {
  const key = crypto.randomBytes(32);
  const sealed = sealJson([{ room_id: 'room_secret' }], key, 'backup-a');
  assert.equal(typeof sealed, 'string');
  assert.equal(Buffer.from(sealed, 'base64').includes(Buffer.from('room_secret')), false);
  assert.deepEqual(openJson(sealed, key, 'backup-a'), [{ room_id: 'room_secret' }]);
  assert.throws(() => openJson(sealed, key, 'backup-b'), { code: 'BACKUP_AUTH_FAILED' });
  assert.throws(() => openJson(sealed, crypto.randomBytes(32), 'backup-a'), { code: 'BACKUP_AUTH_FAILED' });
  for (const junk of ['AAAA', 12, null]) assert.throws(() => openJson(junk, key, 'backup-a'), { code: 'BACKUP_AUTH_FAILED' });
});
