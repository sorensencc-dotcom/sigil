// The one way to replace a file on disk: write a temp file beside it, then
// rename over the target. A reader sees the old file or the new one, never a
// half-written one. On Windows a rename over a file another process holds open
// fails with EPERM or EBUSY for a moment, so the rename is retried.
// atomic-write.test.mjs fails if any other module renames files itself.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RENAME_ATTEMPTS = 5;
const RENAME_DELAY_MS = 20;
const isTransientRenameError = (error) => error.code === 'EPERM' || error.code === 'EBUSY';

function busyWait(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* sync writers cannot await */ }
}

export function renameWithRetry(from, to, { attempts = RENAME_ATTEMPTS, sleepSync = busyWait, rename = fs.renameSync } = {}) {
  for (let i = 1; ; i++) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      if (!isTransientRenameError(error) || i >= attempts) throw error;
      sleepSync(RENAME_DELAY_MS);
    }
  }
}

export async function renameWithRetryAsync(from, to) {
  for (let i = 1; ; i++) {
    try {
      await fs.promises.rename(from, to);
      return;
    } catch (error) {
      if (!isTransientRenameError(error) || i >= RENAME_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, RENAME_DELAY_MS));
    }
  }
}

// The 'wx' create failed because the temp path already exists: it belongs to
// another writer, so leave it alone.
const isOtherWritersTemp = (error) => error.code === 'EEXIST' && error.syscall === 'open';

function tempPathFor(filePath) {
  return path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
}

export function writeFileAtomicSync(filePath, data, { mode, encoding = 'utf8', rename } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = tempPathFor(filePath);
  try {
    fs.writeFileSync(temp, data, { encoding, flag: 'wx', mode });
    renameWithRetry(temp, filePath, rename ? { rename } : {});
  } catch (error) {
    if (!isOtherWritersTemp(error)) {
      try { fs.rmSync(temp, { force: true }); } catch { /* report the write error, not the cleanup one */ }
    }
    throw error;
  }
}

export async function writeFileAtomic(filePath, data, { mode, encoding = 'utf8' } = {}) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const temp = tempPathFor(filePath);
  try {
    await fs.promises.writeFile(temp, data, { encoding, flag: 'wx', mode });
    await renameWithRetryAsync(temp, filePath);
  } catch (error) {
    if (!isOtherWritersTemp(error)) await fs.promises.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
