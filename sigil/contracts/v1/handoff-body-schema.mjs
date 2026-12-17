// Optional handoff block. Checked only when the body declares one.
export const HANDOFF_SUMMARY_MAX = 4000;
export const HANDOFF_LIST_MAX = 20;
export const HANDOFF_ITEM_MAX = 1000;

const HANDOFF_FIELDS = new Set(['summary', 'decisions', 'remaining', 'failed_attempts', 'links']);
const LIST_FIELDS = ['decisions', 'remaining', 'failed_attempts', 'links'];

function fail(field, reason) {
  throw Object.assign(new Error(`Invalid handoff body: ${reason}`), { code: 'INVALID_ENVELOPE', details: { field, reason } });
}

export function isHandoffBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  if (body.handoff && typeof body.handoff === 'object' && !Array.isArray(body.handoff)) return true;
  return body.kind === 'handoff' || body.type === 'handoff';
}

function validateStringList(field, value) {
  if (!Array.isArray(value)) fail(field, 'must be an array');
  if (value.length > HANDOFF_LIST_MAX) fail(field, `must have at most ${HANDOFF_LIST_MAX} entries`);
  if (value.some((item) => typeof item !== 'string' || !item.trim())) fail(field, 'entries must be non-empty strings');
  if (value.some((item) => item.length > HANDOFF_ITEM_MAX)) fail(field, `entries must be at most ${HANDOFF_ITEM_MAX} characters`);
}

function validateHandoffFields(object, prefix) {
  const name = (field) => (prefix ? `${prefix}.${field}` : field);
  if (typeof object.summary !== 'string' || !object.summary.trim()) fail(name('summary'), 'required non-empty string');
  if (object.summary.length > HANDOFF_SUMMARY_MAX) fail(name('summary'), `must be at most ${HANDOFF_SUMMARY_MAX} characters`);
  for (const field of LIST_FIELDS) {
    if (field in object) validateStringList(name(field), object[field]);
  }
}

export function validateHandoffBody(body) {
  if (!isHandoffBody(body)) return;
  if (body.handoff && typeof body.handoff === 'object' && !Array.isArray(body.handoff)) {
    for (const field of Object.keys(body.handoff)) {
      if (!HANDOFF_FIELDS.has(field)) fail(`handoff.${field}`, 'unknown field');
    }
    validateHandoffFields(body.handoff, 'handoff');
    return;
  }
  validateHandoffFields(body, '');
}
