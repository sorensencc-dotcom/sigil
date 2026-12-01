import { parseArgs } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { readCredential, writeCredential, deleteCredential } from './credential-store.mjs';

function printSecretUsage() {
  console.log(`usage: sigil secret <set|get|delete> <target> [options]

Subcommands:
  set <target>     Store a secret in the OS credential store
  get <target>     Verify or read a secret from the OS credential store
  delete <target>  Remove a secret from the OS credential store

Options:
  --from-env <name>      Read secret value from named environment variable
  --generate-wrap-key    Generate a fresh 32-byte base64 wrap key and store it
  --stdin                Read secret value from stdin (recommended to avoid argv exposure)
  --value <val>          Literal secret value (warns: exposes secret in process argv / ps table)
  --show                 Print the raw secret value (default: masked)
  --help                 Show this help message`);
}

export async function cmdSecret(argv, { readStdin = () => fs.readFileSync(0, 'utf8') } = {}) {
  const [subcommand, target, ...rest] = argv;

  if (!subcommand || subcommand === '--help' || subcommand === '-h' || !target) {
    printSecretUsage();
    return;
  }

  const options = {
    'from-env': { type: 'string' },
    'generate-wrap-key': { type: 'boolean', default: false },
    stdin: { type: 'boolean', default: false },
    value: { type: 'string' },
    show: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  };

  const parsed = parseArgs({ args: rest, options, allowPositionals: false });
  if (parsed.values.help) {
    printSecretUsage();
    return;
  }

  if (subcommand === 'set') {
    let secret = parsed.values.value;
    if (parsed.values['from-env']) {
      secret = process.env[parsed.values['from-env']];
      if (!secret) {
        throw new Error(`Environment variable "${parsed.values['from-env']}" is empty or not set`);
      }
    } else if (parsed.values['generate-wrap-key']) {
      secret = crypto.randomBytes(32).toString('base64');
    } else if (parsed.values.stdin) {
      // Explicit only: an implicit read would block a non-TTY caller (scheduled task, agent) that passed no value.
      try {
        secret = readStdin();
        if (typeof secret === 'string') {
          secret = secret.replace(/\r?\n$/, '');
        }
      } catch (err) {
        throw new Error(`Failed to read secret from stdin: ${err?.message || err}`);
      }
    }

    if (!secret) {
      throw new Error('Secret value required: specify --from-env, --generate-wrap-key, --stdin, or --value');
    }

    if (parsed.values.value) {
      console.warn('sigil: warning: passing secret via --value exposes it in process arguments; prefer --stdin or --from-env');
    }

    writeCredential(target, secret);
    console.log(`Stored secret for target "${target}" in credential store.`);
    return;
  }

  if (subcommand === 'get') {
    const secret = readCredential(target);
    if (parsed.values.show) {
      console.log(secret);
    } else {
      const masked = secret.length > 8 ? `${secret.slice(0, 4)}...${secret.slice(-4)} (${secret.length} chars)` : '********';
      console.log(`Secret exists for target "${target}": ${masked}`);
    }
    return;
  }

  if (subcommand === 'delete') {
    deleteCredential(target);
    console.log(`Deleted secret for target "${target}" from credential store.`);
    return;
  }

  console.error(`sigil: unknown secret subcommand "${subcommand}". Allowed: set, get, delete`);
  process.exitCode = 1;
}
