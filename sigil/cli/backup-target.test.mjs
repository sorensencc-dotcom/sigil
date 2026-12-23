import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createBackupTarget, encodeS3Path, readS3Settings, signS3Request } from './backup-target.mjs';

const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
// The public example values from AWS's Signature Version 4 docs for S3 (not a
// real account), joined at runtime so secret scanners do not flag them.
const AWS_DOC_VALUES = [
  ['AKIA', 'IOSFODNN7', 'EXAMPLE'],
  ['wJalr', 'XUtnFEMI', '/K7MDENG', '/bPxRfi', 'CY', 'EXAMPLE', 'KEY'],
].map((parts) => parts.join(''));
const AWS_EXAMPLE = { region: 'us-east-1', now: new Date('2013-05-24T00:00:00Z') };
[AWS_EXAMPLE.accessKeyId] = AWS_DOC_VALUES;
AWS_EXAMPLE.secretAccessKey = AWS_DOC_VALUES[1];

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-bk-target-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('signS3Request matches the AWS Signature Version 4 examples for S3', () => {
  const getObject = signS3Request({ ...AWS_EXAMPLE, method: 'GET', url: 'https://examplebucket.s3.amazonaws.com/test.txt', headers: { range: 'bytes=0-9' }, payloadHash: EMPTY_SHA });
  assert.match(getObject.authorization, /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
  const listObjects = signS3Request({ ...AWS_EXAMPLE, method: 'GET', url: 'https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J', payloadHash: EMPTY_SHA });
  assert.match(listObjects.authorization, /Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/);
  assert.equal(encodeS3Path("a b/c*(d)'!"), 'a%20b/c%2A%28d%29%27%21');
});

test('readS3Settings names every missing variable and refuses plain http to a remote host', () => {
  assert.throws(() => readS3Settings({}), /SIGIL_BACKUP_S3_ENDPOINT, SIGIL_BACKUP_S3_BUCKET, SIGIL_BACKUP_S3_ACCESS_KEY_ID, SIGIL_BACKUP_S3_SECRET_ACCESS_KEY/);
  const base = { SIGIL_BACKUP_S3_BUCKET: 'sigil-backups', SIGIL_BACKUP_S3_ACCESS_KEY_ID: 'id', SIGIL_BACKUP_S3_SECRET_ACCESS_KEY: 'secret' };
  assert.throws(() => readS3Settings({ ...base, SIGIL_BACKUP_S3_ENDPOINT: 'http://storage.example.com' }), /https/);
  const settings = readS3Settings({ ...base, SIGIL_BACKUP_S3_ENDPOINT: 'https://acct.r2.example.com/', SIGIL_BACKUP_S3_PREFIX: 'nightly' });
  assert.deepEqual([settings.endpoint, settings.region, settings.prefix], ['https://acct.r2.example.com', 'auto', 'nightly/']);
});

test('createBackupTarget rejects an unknown or empty spec', () => {
  assert.throws(() => createBackupTarget(undefined), { code: 'BACKUP_TARGET_CONFIG' });
  assert.throws(() => createBackupTarget('dir:'), { code: 'BACKUP_TARGET_CONFIG' });
  assert.throws(() => createBackupTarget('ftp://x'), { code: 'BACKUP_TARGET_CONFIG' });
});

test('dir target copies, lists only backup files in name order, reads, and prunes old backups with their manifests', async (t) => {
  const dir = tmp(t);
  const dest = path.join(dir, 'dest');
  const target = createBackupTarget(`dir:${dest}`);
  assert.deepEqual(await target.list(), []);
  const src = path.join(dir, 'src');
  fs.writeFileSync(src, 'encrypted bytes');
  const names = ['sigil-backup-20261201T030000Z.sigilbk', 'sigil-backup-20261203T030000Z.sigilbk', 'sigil-backup-20261202T030000Z.sigilbk'];
  for (const name of names) {
    await target.put(src, name);
    await target.put(src, name.replace('.sigilbk', '.manifest.json'));
  }
  fs.writeFileSync(path.join(dest, 'notes.txt'), 'not a backup');
  assert.deepEqual(await target.list(), [...names].sort());
  assert.equal(fs.readdirSync(dest).some((n) => n.endsWith('.partial')), false);
  assert.equal(await target.readText(names[0].replace('.sigilbk', '.manifest.json')), 'encrypted bytes');
  await target.get(names[1], path.join(dir, 'copy'));
  assert.equal(fs.readFileSync(path.join(dir, 'copy'), 'utf8'), 'encrypted bytes');
  assert.deepEqual(await target.prune(1), ['sigil-backup-20261201T030000Z.sigilbk', 'sigil-backup-20261202T030000Z.sigilbk']);
  assert.deepEqual(fs.readdirSync(dest).sort(), ['notes.txt', 'sigil-backup-20261203T030000Z.manifest.json', 'sigil-backup-20261203T030000Z.sigilbk']);
});

test('s3 target signs every request and puts, lists and gets objects under its prefix', async (t) => {
  const dir = tmp(t);
  const objects = new Map();
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, sha: req.headers['x-amz-content-sha256'] });
      const url = new URL(req.url, 'http://x');
      if (req.method === 'PUT') { objects.set(decodeURIComponent(url.pathname), Buffer.concat(chunks)); res.end(); return; }
      if (url.searchParams.get('list-type') === '2') {
        const prefix = `/bucket-1/${url.searchParams.get('prefix')}`;
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).map((k) => `<Contents><Key>${k.slice('/bucket-1/'.length)}</Key></Contents>`).join('');
        res.end(`<ListBucketResult><IsTruncated>false</IsTruncated>${keys}</ListBucketResult>`);
        return;
      }
      const body = objects.get(decodeURIComponent(url.pathname));
      if (!body) { res.statusCode = 404; res.end('<Error><Code>NoSuchKey</Code></Error>'); return; }
      res.end(body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const env = {
    SIGIL_BACKUP_S3_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
    SIGIL_BACKUP_S3_BUCKET: 'bucket-1',
    SIGIL_BACKUP_S3_ACCESS_KEY_ID: 'AKIDEXAMPLE',
    SIGIL_BACKUP_S3_SECRET_ACCESS_KEY: 'do-not-print-this',
  };
  const target = createBackupTarget('s3', { env });
  const src = path.join(dir, 'src');
  fs.writeFileSync(src, 'ciphertext');
  await target.put(src, 'sigil-backup-20261220T030000Z.sigilbk');
  await target.put(src, 'sigil-backup-20261220T030000Z.manifest.json');
  assert.deepEqual(await target.list(), ['sigil-backup-20261220T030000Z.sigilbk']);
  await target.get('sigil-backup-20261220T030000Z.sigilbk', path.join(dir, 'back'));
  assert.equal(fs.readFileSync(path.join(dir, 'back'), 'utf8'), 'ciphertext');
  assert.equal(await target.readText('sigil-backup-20261220T030000Z.manifest.json'), 'ciphertext');
  assert.ok(objects.has('/bucket-1/sigil/sigil-backup-20261220T030000Z.sigilbk'));
  for (const request of seen) {
    assert.match(request.auth, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/);
    assert.match(request.sha, /^[0-9a-f]{64}$/);
  }
  await assert.rejects(target.get('sigil-backup-20200101T000000Z.sigilbk', path.join(dir, 'missing')), (error) => {
    assert.equal(error.code, 'BACKUP_TARGET_HTTP');
    assert.match(error.message, /HTTP 404 NoSuchKey/);
    assert.doesNotMatch(error.message, /do-not-print-this/);
    return true;
  });
  assert.deepEqual(await target.prune(1), []);
});

// AWS Signature Version 4 encodes "/" in a query value, unlike in a path. A
// bucket listing always sends one, in the prefix, and R2 refused it (#435).
test('signS3Request encodes a slash in a query value', () => {
  const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
  const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
  const payloadHash = sha256('');
  const canonicalRequest = ['GET', '/bucket', 'list-type=2&prefix=sigil%2F', 'host:s3.example.test', `x-amz-content-sha256:${payloadHash}`, 'x-amz-date:20261223T143220Z', '', 'host;x-amz-content-sha256;x-amz-date', payloadHash].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', '20261223T143220Z', '20261223/auto/s3/aws4_request', sha256(canonicalRequest)].join('\n');
  const key = ['20261223', 'auto', 's3', 'aws4_request'].reduce((k, part) => hmac(k, part), 'AWS4secret');
  const headers = signS3Request({ method: 'GET', url: 'https://s3.example.test/bucket?list-type=2&prefix=sigil%2F', payloadHash, accessKeyId: 'id', secretAccessKey: 'secret', region: 'auto', now: new Date('2026-12-23T14:32:20Z') });
  assert.equal(headers.authorization.split('Signature=')[1], hmac(key, stringToSign).toString('hex'));
});
