import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WIN_HELPER = path.join(__dirname, 'wincred-helper.ps1');

// In-memory mock store for hermetic testing
let memoryStore = null;

export function setMemoryCredentialStore(mapOrNull) {
  memoryStore = mapOrNull;
}

export function isCredentialRef(ref) {
  if (typeof ref !== 'string') return false;
  return ref.startsWith('cred:') || ref.startsWith('credential:');
}

export function parseCredentialRef(ref) {
  if (!isCredentialRef(ref)) return ref;
  return ref.startsWith('credential:') ? ref.slice('credential:'.length) : ref.slice('cred:'.length);
}

function defaultExecFn(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    ...options,
  });
}

export function findPowerShell() {
  const candidates = process.platform === 'win32' ? ['powershell.exe', 'pwsh'] : ['pwsh'];
  for (const cmd of candidates) {
    const res = spawnSync(cmd, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (!res.error && res.status === 0) return cmd;
  }
  return 'powershell.exe';
}

export function getLinuxKeystorePath(customPath) {
  if (customPath) return customPath;
  if (process.env.SIGIL_KEYSTORE_PATH) return process.env.SIGIL_KEYSTORE_PATH;
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(configHome, 'sigil', 'credentials.json');
}

export function readLinuxFileKeystore(keystorePath) {
  const filePath = getLinuxKeystorePath(keystorePath);
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function writeLinuxFileKeystore(target, secret, keystorePath) {
  const filePath = getLinuxKeystorePath(keystorePath);
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  let data = {};
  if (fs.existsSync(filePath)) {
    try {
      data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      data = {};
    }
  }
  data[target] = secret;
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'w' });
  return true;
}

export function deleteLinuxFileKeystore(target, keystorePath) {
  const filePath = getLinuxKeystorePath(keystorePath);
  if (!fs.existsSync(filePath)) return true;
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (target in data) {
      delete data[target];
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'w' });
    }
  } catch {}
  return true;
}

export function readCredential(target, { platform = process.platform, execFn = defaultExecFn, keystorePath } = {}) {
  if (memoryStore) {
    if (!memoryStore.has(target)) {
      throw Object.assign(new Error(`Credential "${target}" not found in credential store`), {
        code: 'CREDENTIAL_NOT_FOUND',
      });
    }
    return memoryStore.get(target);
  }

  if (platform === 'win32') {
    const ps = findPowerShell();
    const res = execFn(ps, [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      WIN_HELPER,
      '-Action',
      'Read',
      '-Target',
      target,
    ]);

    if (res.status === 2 || (res.stderr && res.stderr.includes('CREDENTIAL_NOT_FOUND'))) {
      throw Object.assign(new Error(`Credential "${target}" not found in Windows Credential Manager`), {
        code: 'CREDENTIAL_NOT_FOUND',
      });
    }

    if (res.status !== 0 || res.error) {
      const msg = res.stderr?.trim() || res.error?.message || `exit code ${res.status}`;
      throw Object.assign(new Error(`Failed to read credential "${target}" from Windows Credential Manager: ${msg}`), {
        code: 'CREDENTIAL_STORE_ERROR',
      });
    }

    return res.stdout;
  }

  if (platform === 'darwin') {
    const res = execFn('security', ['find-generic-password', '-s', target, '-w']);
    if (res.status !== 0) {
      throw Object.assign(new Error(`Credential "${target}" not found in macOS Keychain`), {
        code: 'CREDENTIAL_NOT_FOUND',
      });
    }
    return res.stdout?.trim();
  }

  if (platform === 'linux') {
    try {
      const res = execFn('secret-tool', ['lookup', 'sigil', target]);
      if (!res.error && res.status === 0 && res.stdout && res.stdout.trim()) {
        return res.stdout.trim();
      }
    } catch {}

    const fileData = readLinuxFileKeystore(keystorePath);
    if (fileData && fileData[target]) {
      return fileData[target];
    }

    throw Object.assign(new Error(`Credential "${target}" not found in Linux credential store`), {
      code: 'CREDENTIAL_NOT_FOUND',
    });
  }

  throw Object.assign(new Error(`Unsupported credential platform: ${platform}`), {
    code: 'PLATFORM_UNSUPPORTED',
  });
}

// `security -i` reads commands from stdin, so the secret never appears in a
// child process's argument list. The secret goes as hex (-X), so any bytes,
// line breaks included, survive; the service and account names are
// double-quoted with backslash escapes, and a line break in them is refused
// because it would end the command.
export function quoteSecurityArg(value) {
  const text = String(value);
  if (/[\r\n\0]/.test(text)) {
    throw Object.assign(new Error('Keychain service and account names cannot contain line breaks or NUL'), {
      code: 'CREDENTIAL_NAME_INVALID',
    });
  }
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function writeMacKeychain(target, secret, execFn) {
  const account = process.env.USER || 'sigil';
  const hex = Buffer.from(String(secret), 'utf8').toString('hex');
  const command = [
    'add-generic-password',
    '-U',
    '-s',
    quoteSecurityArg(target),
    '-a',
    quoteSecurityArg(account),
    '-X',
    hex,
  ].join(' ');
  const res = execFn('security', ['-i'], { input: `${command}\n` });
  if (res.error || res.status !== 0) {
    throw Object.assign(
      new Error(`Failed to write credential "${target}" to macOS Keychain: ${res.stderr?.trim() || res.error?.message || `exit code ${res.status}`}`),
      { code: 'CREDENTIAL_STORE_ERROR' }
    );
  }
  // Interactive mode can exit 0 when the command inside it failed, so read the
  // item back and compare. find-generic-password returns it on stdout only, as
  // text or, for some values, as hex.
  const check = execFn('security', ['find-generic-password', '-s', target, '-a', account, '-w']);
  const stored = typeof check.stdout === 'string' ? check.stdout.replace(/\r?\n$/, '') : null;
  if (!check.error && check.status === 0 && (stored === secret || stored?.toLowerCase() === hex)) {
    return;
  }
  // The add may have gone through even though the read-back failed, so say so
  // rather than report a clean failure.
  throw Object.assign(
    new Error(
      `Could not confirm credential "${target}" in macOS Keychain; it may or may not be saved. ` +
        `Check with: security find-generic-password -s "${target}" -a "${account}"`
    ),
    { code: 'CREDENTIAL_STORE_UNCONFIRMED' }
  );
}

export function writeCredential(target, secret, { platform = process.platform, execFn = defaultExecFn, keystorePath } = {}) {
  if (!secret) {
    throw Object.assign(new Error('Cannot store empty secret'), { code: 'SECRET_EMPTY' });
  }

  if (memoryStore) {
    memoryStore.set(target, secret);
    return true;
  }

  if (platform === 'win32') {
    const ps = findPowerShell();
    const res = execFn(
      ps,
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        WIN_HELPER,
        '-Action',
        'Write',
        '-Target',
        target,
      ],
      { input: secret }
    );

    if (res.status !== 0 || res.error) {
      const msg = res.stderr?.trim() || res.error?.message || `exit code ${res.status}`;
      throw Object.assign(new Error(`Failed to write credential "${target}" to Windows Credential Manager: ${msg}`), {
        code: 'CREDENTIAL_STORE_ERROR',
      });
    }

    return true;
  }

  if (platform === 'darwin') {
    writeMacKeychain(target, secret, execFn);
    return true;
  }

  if (platform === 'linux') {
    let stored = false;
    try {
      const res = execFn('secret-tool', ['store', '--label', target, 'sigil', target], {
        input: secret,
      });
      if (!res.error && res.status === 0) {
        stored = true;
      }
    } catch {}

    if (!stored) {
      try {
        writeLinuxFileKeystore(target, secret, keystorePath);
        stored = true;
      } catch (err) {
        throw Object.assign(new Error(`Failed to write credential "${target}" to file keystore: ${err.message}`), {
          code: 'CREDENTIAL_STORE_ERROR',
        });
      }
    }

    if (!stored) {
      throw Object.assign(new Error(`Failed to write credential "${target}" to Linux credential store`), {
        code: 'CREDENTIAL_STORE_ERROR',
      });
    }
    return true;
  }

  throw Object.assign(new Error(`Unsupported credential platform: ${platform}`), {
    code: 'PLATFORM_UNSUPPORTED',
  });
}

export function deleteCredential(target, { platform = process.platform, execFn = defaultExecFn, keystorePath } = {}) {
  if (memoryStore) {
    memoryStore.delete(target);
    return true;
  }

  if (platform === 'win32') {
    const ps = findPowerShell();
    const res = execFn(ps, [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      WIN_HELPER,
      '-Action',
      'Delete',
      '-Target',
      target,
    ]);

    if (res.status !== 0 && res.error) {
      const msg = res.stderr?.trim() || res.error?.message || `exit code ${res.status}`;
      throw Object.assign(new Error(`Failed to delete credential "${target}": ${msg}`), {
        code: 'CREDENTIAL_STORE_ERROR',
      });
    }
    return true;
  }

  if (platform === 'darwin') {
    execFn('security', ['delete-generic-password', '-s', target]);
    return true;
  }

  if (platform === 'linux') {
    try {
      execFn('secret-tool', ['clear', 'sigil', target]);
    } catch {}
    deleteLinuxFileKeystore(target, keystorePath);
    return true;
  }

  return true;
}
