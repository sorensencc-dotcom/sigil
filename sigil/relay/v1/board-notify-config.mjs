// Board notify configuration: validation (static) and env resolution (startup).
// Errors name only config paths or environment variable names, never secret
// values or email addresses.
import fs from 'node:fs';
import { ADDRESS, EMAIL_PROVIDERS } from '../../bridges/v1/email-transport.mjs';

export const NOTIFY_CHANNELS = Object.freeze(['email', 'webhook', 'bridge', 'none']);
export const NOTIFY_EVENTS = Object.freeze(['mention', 'assignment']);
export const EMAIL_BODY_MODES = Object.freeze(['pointer', 'instruction']);

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;
const invalidConfig = (message) => Object.assign(new Error(message), { code: 'INVALID_CONFIG' });

/**
 * Validates a `relay.notify` block structurally without reading environment variables.
 * Returns an array of `{ code, path, message }` issues.
 */
export function validateNotifyConfig(notify, pathPrefix = 'relay.notify') {
  const issues = [];
  if (!isPlainObject(notify)) {
    issues.push({ code: 'NOTIFY_INVALID', path: pathPrefix, message: `${pathPrefix} must be an object` });
    return issues;
  }

  if (notify.kanban_boards !== undefined) {
    if (!Array.isArray(notify.kanban_boards) || !notify.kanban_boards.every(isNonEmptyString)) {
      issues.push({
        code: 'NOTIFY_KANBAN_BOARDS_INVALID',
        path: `${pathPrefix}.kanban_boards`,
        message: `${pathPrefix}.kanban_boards must be an array of board IDs`,
      });
    }
  }

  const endpoints = notify.endpoints ?? {};
  if (!isPlainObject(endpoints)) {
    issues.push({ code: 'NOTIFY_ENDPOINTS_INVALID', path: `${pathPrefix}.endpoints`, message: `${pathPrefix}.endpoints must be an object` });
    return issues;
  }

  let usesEmail = false;
  for (const [endpointId, ep] of Object.entries(endpoints)) {
    const epPath = `${pathPrefix}.endpoints.${endpointId}`;
    if (!isPlainObject(ep)) {
      issues.push({ code: 'NOTIFY_ENDPOINT_INVALID', path: epPath, message: `${epPath} must be an object` });
      continue;
    }
    const channel = ep.channel ?? 'email';
    if (!NOTIFY_CHANNELS.includes(channel)) {
      issues.push({ code: 'NOTIFY_CHANNEL_INVALID', path: `${epPath}.channel`, message: `${epPath}.channel must be one of ${NOTIFY_CHANNELS.join(', ')}` });
      continue;
    }
    if (channel === 'webhook') {
      issues.push({ code: 'NOTIFY_CHANNEL_UNSUPPORTED', path: `${epPath}.channel`, message: `${epPath}.channel "webhook" is not supported yet` });
      continue;
    }
    if (ep.events !== undefined) {
      if (!Array.isArray(ep.events) || ep.events.length === 0 || !ep.events.every((e) => NOTIFY_EVENTS.includes(e))) {
        issues.push({
          code: 'NOTIFY_EVENTS_INVALID',
          path: `${epPath}.events`,
          message: `${epPath}.events must be a non-empty array of ${NOTIFY_EVENTS.join(', ')}`,
        });
      }
    }
    if (channel === 'email') {
      usesEmail = true;
      if (!isPlainObject(ep.email)) {
        issues.push({ code: 'NOTIFY_EMAIL_REQUIRED', path: `${epPath}.email`, message: `${epPath}.email is required when channel is email` });
      } else {
        if (!isNonEmptyString(ep.email.to_env)) {
          issues.push({ code: 'NOTIFY_EMAIL_TO_ENV_REQUIRED', path: `${epPath}.email.to_env`, message: `${epPath}.email.to_env is required` });
        }
        const bodyMode = ep.email.body ?? 'pointer';
        if (!EMAIL_BODY_MODES.includes(bodyMode)) {
          issues.push({ code: 'NOTIFY_EMAIL_BODY_INVALID', path: `${epPath}.email.body`, message: `${epPath}.email.body must be one of ${EMAIL_BODY_MODES.join(', ')}` });
        } else if (bodyMode === 'instruction') {
          issues.push({ code: 'NOTIFY_EMAIL_BODY_UNSUPPORTED', path: `${epPath}.email.body`, message: `${epPath}.email.body "instruction" is not supported yet` });
        }
      }
    }
  }

  if (usesEmail) {
    const emailPath = `${pathPrefix}.email`;
    if (!isPlainObject(notify.email)) {
      issues.push({ code: 'NOTIFY_EMAIL_CONFIG_REQUIRED', path: emailPath, message: `${emailPath} is required when any endpoint uses email` });
    } else {
      if (!EMAIL_PROVIDERS.includes(notify.email.provider)) {
        issues.push({ code: 'NOTIFY_EMAIL_PROVIDER_INVALID', path: `${emailPath}.provider`, message: `${emailPath}.provider must be one of ${EMAIL_PROVIDERS.join(', ')}` });
      }
      if (!isNonEmptyString(notify.email.api_key_env)) {
        issues.push({ code: 'NOTIFY_EMAIL_API_KEY_ENV_REQUIRED', path: `${emailPath}.api_key_env`, message: `${emailPath}.api_key_env is required` });
      }
      if (!isNonEmptyString(notify.email.from_env)) {
        issues.push({ code: 'NOTIFY_EMAIL_FROM_ENV_REQUIRED', path: `${emailPath}.from_env`, message: `${emailPath}.from_env is required` });
      }
      if (notify.email.reply_to_env !== undefined && !isNonEmptyString(notify.email.reply_to_env)) {
        issues.push({ code: 'NOTIFY_EMAIL_REPLY_TO_ENV_INVALID', path: `${emailPath}.reply_to_env`, message: `${emailPath}.reply_to_env must be a non-empty environment variable name` });
      }
    }
  }

  return issues;
}

function readEnvSecret(env, varName, label) {
  const value = env[varName];
  if (!isNonEmptyString(value)) {
    throw invalidConfig(`Missing required environment variable ${varName} (${label})`);
  }
  return value.trim();
}

function readEnvAddress(env, varName, label) {
  const value = readEnvSecret(env, varName, label);
  if (!ADDRESS.test(value)) {
    throw invalidConfig(`Environment variable ${varName} (${label}) must be a bare email address`);
  }
  return value;
}

/**
 * Validates `notify` and resolves environment variables for active blocks.
 * Throws INVALID_CONFIG (naming only the variable/path, never its value).
 */
export function resolveBoardNotifyConfig(notify, env = process.env) {
  if (notify == null) return null;
  const issues = validateNotifyConfig(notify);
  if (issues.length > 0) {
    throw invalidConfig(issues.map((i) => i.message).join('; '));
  }

  const endpoints = new Map();
  let usesEmail = false;
  for (const [endpointId, ep] of Object.entries(notify.endpoints ?? {})) {
    const channel = ep.channel ?? 'email';
    const events = ep.events ? [...new Set(ep.events)] : [...NOTIFY_EVENTS];
    if (channel === 'email') {
      usesEmail = true;
      const to = readEnvAddress(env, ep.email.to_env, `recipient for ${endpointId}`);
      endpoints.set(endpointId, { channel, events, email: { to, body: ep.email.body ?? 'pointer' } });
    } else {
      endpoints.set(endpointId, { channel, events, email: null });
    }
  }

  let email = null;
  if (usesEmail) {
    const apiKey = readEnvSecret(env, notify.email.api_key_env, 'board notify email API key');
    const from = readEnvAddress(env, notify.email.from_env, 'board notify sender address');
    const replyTo = notify.email.reply_to_env
      ? readEnvAddress(env, notify.email.reply_to_env, 'board notify Reply-To address')
      : null;
    email = { provider: notify.email.provider, apiKey, from, replyTo };
  }

  const kanbanBoards = new Set(Array.isArray(notify.kanban_boards) ? notify.kanban_boards.map((id) => id.trim()) : []);
  return { email, endpoints, kanbanBoards };
}

/**
 * Startup warnings for a resolved notify config. Each entry is a log object
 * that names no address or secret. Today: email is on but no Reply-To is set,
 * so replies go to the sender address, which may not receive mail.
 */
export function boardNotifyStartupWarnings(notifyConfig) {
  if (notifyConfig?.email && !notifyConfig.email.replyTo) {
    return [{
      event: 'board_notify.reply_to_unset',
      message: 'relay.notify.email.reply_to_env is not set, so replies to board email go to the sender address and bounce if it cannot receive mail',
    }];
  }
  return [];
}

export function loadBoardNotifyConfigFile(filePath, env = process.env) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw invalidConfig(`Cannot read notify config file: ${error.code ?? 'READ_ERROR'}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalidConfig('Notify config file must contain valid JSON');
  }
  const notify = parsed?.relay && 'notify' in parsed.relay
    ? parsed.relay.notify
    : (parsed && 'notify' in parsed ? parsed.notify : parsed);
  return resolveBoardNotifyConfig(notify, env);
}
