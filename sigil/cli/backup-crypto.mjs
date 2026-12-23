// Issue #435: backup files leave this machine, so they are encrypted here
// first. One file is MAGIC | iv (12) | AES-256-GCM ciphertext | tag (16); the
// magic and iv are authenticated as AAD. Encryption and decryption stream, so
// a large dump never sits in memory. The backup key is its own 32-byte key:
// it must differ from the room and bot wrap keys, because a dump holds the
// wrapped keys and one leaked secret must not open both.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { loadWrapKey } from '../relay/v1/key-wrap.mjs';

export const BACKUP_MAGIC = Buffer.from('SIGILBK1', 'ascii');
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = BACKUP_MAGIC.length + IV_BYTES;

export const DEFAULT_BACKUP_KEY_ENV = 'SIGIL_BACKUP_KEY';
export const DEFAULT_WRAP_KEY_ENVS = ['SIGIL_ROOM_KEY_WRAP_KEY', 'SIGIL_ROOM_BOT_KEY_WRAP_KEY'];

function backupError(message, code) {
  return Object.assign(new Error(message), { code });
}

/**
 * Loads the backup key from an environment variable or credential reference
 * (same forms as the wrap keys). Refuses a key equal to any wrap key that is
 * set, so the dump and the keys that open its wrapped signing keys never share
 * one secret.
 */
export function loadBackupKey(ref = DEFAULT_BACKUP_KEY_ENV, { env = process.env, wrapKeyRefs = DEFAULT_WRAP_KEY_ENVS, load = loadWrapKey } = {}) {
  let key;
  try {
    key = load(ref, env);
  } catch (error) {
    if (error.code === 'WRAP_KEY_UNAVAILABLE') throw backupError(`backup key "${ref}" is not set`, 'BACKUP_KEY_UNAVAILABLE');
    if (error.code === 'WRAP_KEY_INVALID') throw backupError('backup key must be 32 bytes, base64-encoded', 'BACKUP_KEY_INVALID');
    throw error;
  }
  for (const wrapRef of wrapKeyRefs) {
    if (!wrapRef) continue;
    if (wrapRef === ref) throw backupError(`backup key "${ref}" must not be a wrap key`, 'BACKUP_KEY_REUSED');
    let wrapKey;
    try { wrapKey = load(wrapRef, env); } catch { continue; }
    if (crypto.timingSafeEqual(wrapKey, key)) {
      throw backupError(`backup key "${ref}" has the same value as wrap key "${wrapRef}"; use a separate key`, 'BACKUP_KEY_REUSED');
    }
  }
  return key;
}

export async function encryptFile(sourcePath, destPath, key) {
  const iv = crypto.randomBytes(IV_BYTES);
  const header = Buffer.concat([BACKUP_MAGIC, iv]);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(header);
  const out = fs.createWriteStream(destPath, { flags: 'wx', mode: 0o600 });
  out.write(header);
  await pipeline(fs.createReadStream(sourcePath), cipher, out, { end: false });
  await new Promise((resolve, reject) => out.end(cipher.getAuthTag(), (error) => (error ? reject(error) : resolve())));
}

export async function decryptFile(sourcePath, destPath, key) {
  const { size } = await fs.promises.stat(sourcePath);
  if (size < HEADER_BYTES + TAG_BYTES) throw backupError(`${sourcePath} is too short to be a Sigil backup`, 'BACKUP_FORMAT');
  const handle = await fs.promises.open(sourcePath, 'r');
  let header;
  let tag;
  try {
    header = Buffer.alloc(HEADER_BYTES);
    await handle.read(header, 0, HEADER_BYTES, 0);
    tag = Buffer.alloc(TAG_BYTES);
    await handle.read(tag, 0, TAG_BYTES, size - TAG_BYTES);
  } finally {
    await handle.close();
  }
  if (!header.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) throw backupError(`${sourcePath} is not a Sigil backup`, 'BACKUP_FORMAT');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, header.subarray(BACKUP_MAGIC.length), { authTagLength: TAG_BYTES });
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  try {
    await pipeline(
      fs.createReadStream(sourcePath, { start: HEADER_BYTES, end: size - TAG_BYTES - 1 }),
      decipher,
      fs.createWriteStream(destPath, { flags: 'wx', mode: 0o600 }),
    );
  } catch (error) {
    await fs.promises.rm(destPath, { force: true });
    if (/auth|unable to authenticate/i.test(error.message)) {
      throw backupError(`${sourcePath} failed its integrity check: wrong backup key, or the file was changed`, 'BACKUP_AUTH_FAILED');
    }
    throw error;
  }
}

/** Encrypts a small JSON value to base64 text (iv | ciphertext | tag). `context` is authenticated, so the text opens only beside what it was made for. */
export function sealJson(value, key, context) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(context, 'utf8'));
  return Buffer.concat([iv, cipher.update(JSON.stringify(value), 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

export function openJson(sealed, key, context) {
  try {
    const bytes = Buffer.from(sealed, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(context, 'utf8'));
    decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(IV_BYTES, -TAG_BYTES)), decipher.final()]).toString('utf8'));
  } catch {
    throw backupError('an encrypted record failed its integrity check: wrong backup key, or it was changed', 'BACKUP_AUTH_FAILED');
  }
}

export async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest('hex');
}
