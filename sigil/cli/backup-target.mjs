// Issue #435: where encrypted backups go. Two kinds, chosen by a target spec:
//   dir:<path>  a folder, normally one a sync client copies off this machine
//               (for example a Google Drive or OneDrive folder) or a mounted
//               drive. Old backups are pruned here.
//   s3          an S3-compatible bucket such as Cloudflare R2. Settings come
//               from SIGIL_BACKUP_S3_* variables; requests are signed with
//               AWS Signature Version 4 using node:crypto, so no SDK is added.
//               Old objects are left to the bucket's own lifecycle rule.
// Files are only ever encrypted backups and their plain manifests.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { renameWithRetryAsync } from '../relay/v1/atomic-write.mjs';
import { isExactLoopbackHost } from '../contracts/v1/loopback-host.mjs';

export const BACKUP_FILE_PATTERN = /^sigil-backup-\d{8}T\d{6}Z\.sigilbk$/;

export const manifestNameFor = (backupName) => backupName.replace(/\.sigilbk$/, '.manifest.json');

function targetError(message, code = 'BACKUP_TARGET') {
  return Object.assign(new Error(message), { code });
}

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

const encodeRfc3986 = (value) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

// RFC 3986 unreserved characters stay as they are; S3 keys keep their slashes.
export function encodeS3Path(value) {
  return value.split('/').map(encodeRfc3986).join('/');
}

/**
 * AWS Signature Version 4 for one S3 request. `headers` must not include
 * authorization; host, x-amz-date and x-amz-content-sha256 are added here.
 * Returns the full header set to send.
 */
export function signS3Request({ method, url, headers = {}, payloadHash, accessKeyId, secretAccessKey, region, now = new Date(), service = 's3' }) {
  const target = new URL(url);
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const all = { ...headers, host: target.host, 'x-amz-date': amzDate, 'x-amz-content-sha256': payloadHash };
  const lower = Object.entries(all).map(([name, value]) => [name.toLowerCase(), String(value).trim().replace(/\s+/g, ' ')]);
  lower.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const signedHeaders = lower.map(([name]) => name).join(';');
  const canonicalHeaders = lower.map(([name, value]) => `${name}:${value}\n`).join('');
  const query = [...target.searchParams.entries()]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonicalRequest = [method, target.pathname || '/', query, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), 'aws4_request');
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  return {
    ...Object.fromEntries(lower.filter(([name]) => name !== 'host')),
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function createDirTarget(dir) {
  const resolved = path.resolve(dir);
  return {
    kind: 'dir',
    describe: () => 'a folder target',
    async put(localPath, name) {
      await fs.promises.mkdir(resolved, { recursive: true });
      const finalPath = path.join(resolved, name);
      const tempPath = `${finalPath}.${crypto.randomUUID()}.partial`;
      try {
        await fs.promises.copyFile(localPath, tempPath, fs.constants.COPYFILE_EXCL);
        await renameWithRetryAsync(tempPath, finalPath);
      } finally {
        await fs.promises.rm(tempPath, { force: true });
      }
    },
    async list() {
      let names;
      try { names = await fs.promises.readdir(resolved); } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
      return names.filter((name) => BACKUP_FILE_PATTERN.test(name)).sort();
    },
    async get(name, localPath) {
      await fs.promises.copyFile(path.join(resolved, name), localPath, fs.constants.COPYFILE_EXCL);
    },
    async readText(name) {
      return fs.promises.readFile(path.join(resolved, name), 'utf8');
    },
    async prune(keep) {
      const names = await this.list();
      const removed = [];
      for (const name of names.slice(0, Math.max(0, names.length - keep))) {
        await fs.promises.rm(path.join(resolved, name), { force: true });
        await fs.promises.rm(path.join(resolved, manifestNameFor(name)), { force: true });
        removed.push(name);
      }
      return removed;
    },
  };
}

export function readS3Settings(env = process.env) {
  const settings = {
    endpoint: env.SIGIL_BACKUP_S3_ENDPOINT,
    bucket: env.SIGIL_BACKUP_S3_BUCKET,
    accessKeyId: env.SIGIL_BACKUP_S3_ACCESS_KEY_ID,
    secretAccessKey: env.SIGIL_BACKUP_S3_SECRET_ACCESS_KEY,
    region: env.SIGIL_BACKUP_S3_REGION || 'auto',
    prefix: env.SIGIL_BACKUP_S3_PREFIX ?? 'sigil/',
  };
  const missing = [['endpoint', 'SIGIL_BACKUP_S3_ENDPOINT'], ['bucket', 'SIGIL_BACKUP_S3_BUCKET'], ['accessKeyId', 'SIGIL_BACKUP_S3_ACCESS_KEY_ID'], ['secretAccessKey', 'SIGIL_BACKUP_S3_SECRET_ACCESS_KEY']]
    .filter(([field]) => !settings[field]).map(([, name]) => name);
  if (missing.length) throw targetError(`s3 backup target needs ${missing.join(', ')}`, 'BACKUP_TARGET_CONFIG');
  let endpoint;
  try { endpoint = new URL(settings.endpoint); } catch { throw targetError('SIGIL_BACKUP_S3_ENDPOINT must be a URL', 'BACKUP_TARGET_CONFIG'); }
  if (endpoint.protocol !== 'https:' && !isExactLoopbackHost(endpoint.hostname)) {
    throw targetError('SIGIL_BACKUP_S3_ENDPOINT must use https', 'BACKUP_TARGET_CONFIG');
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(settings.bucket)) throw targetError('SIGIL_BACKUP_S3_BUCKET is not a valid bucket name', 'BACKUP_TARGET_CONFIG');
  if (settings.prefix && !settings.prefix.endsWith('/')) settings.prefix += '/';
  settings.endpoint = endpoint.origin;
  return settings;
}

function createS3Target(settings, { fetchImpl = globalThis.fetch, now = () => new Date() } = {}) {
  const objectUrl = (key) => `${settings.endpoint}/${settings.bucket}/${encodeS3Path(key)}`;
  async function send(method, url, { body, headers = {} } = {}) {
    const payloadHash = sha256Hex(body ?? '');
    const signed = signS3Request({ method, url, headers, payloadHash, accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey, region: settings.region, now: now() });
    const response = await fetchImpl(url, { method, headers: signed, body });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1];
      throw targetError(`s3 ${method} failed: HTTP ${response.status}${code ? ` ${code}` : ''}`, 'BACKUP_TARGET_HTTP');
    }
    return response;
  }
  return {
    kind: 's3',
    describe: () => 'an S3-compatible bucket',
    async put(localPath, name) {
      const body = await fs.promises.readFile(localPath);
      const contentType = name.endsWith('.json') ? 'application/json' : 'application/octet-stream';
      await send('PUT', objectUrl(settings.prefix + name), { body, headers: { 'content-type': contentType } });
    },
    async list() {
      const names = [];
      let token;
      do {
        const url = new URL(`${settings.endpoint}/${settings.bucket}`);
        url.searchParams.set('list-type', '2');
        url.searchParams.set('prefix', settings.prefix);
        if (token) url.searchParams.set('continuation-token', token);
        const xml = await (await send('GET', url.toString())).text();
        for (const match of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) {
          const name = match[1].replace(/&amp;/g, '&').slice(settings.prefix.length);
          if (BACKUP_FILE_PATTERN.test(name)) names.push(name);
        }
        token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] : undefined;
      } while (token);
      return names.sort();
    },
    async get(name, localPath) {
      const response = await send('GET', objectUrl(settings.prefix + name));
      await fs.promises.writeFile(localPath, Buffer.from(await response.arrayBuffer()), { flag: 'wx', mode: 0o600 });
    },
    async readText(name) {
      return (await send('GET', objectUrl(settings.prefix + name))).text();
    },
    async prune() {
      return [];
    },
  };
}

/** Parses a target spec (`dir:<path>` or `s3`). */
export function createBackupTarget(spec, { env = process.env, fetchImpl, now } = {}) {
  if (!spec) throw targetError('no backup target: pass --target dir:<path> or --target s3, or set SIGIL_BACKUP_TARGET', 'BACKUP_TARGET_CONFIG');
  if (spec.startsWith('dir:')) {
    const dir = spec.slice(4);
    if (!dir) throw targetError('dir target needs a path, for example dir:/backups/sigil', 'BACKUP_TARGET_CONFIG');
    return createDirTarget(dir);
  }
  if (spec === 's3') return createS3Target(readS3Settings(env), { fetchImpl, now });
  throw targetError(`unknown backup target "${spec}": use dir:<path> or s3`, 'BACKUP_TARGET_CONFIG');
}
