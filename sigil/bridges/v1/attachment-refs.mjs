// Room attachment references (#276) as agent context: the four signed fields,
// never file bytes. Bridges have no way to fetch the file, so a reference only
// tells the agent that a file is there.
const FIELDS = ['attachment_id', 'media_type', 'bytes', 'sha256'];

export function attachmentRefs(body) {
  const list = Array.isArray(body?.attachments) ? body.attachments : [];
  return list.filter((entry) => entry && typeof entry === 'object')
    .map((entry) => Object.fromEntries(FIELDS.map((field) => [field, entry[field]])));
}

// `{ attachments }` to spread into a payload, or nothing, so frames for
// messages without files stay as they were.
export function attachmentField(refs) {
  return refs?.length ? { attachments: refs } : {};
}

// Prompt form. Callers escape `<` in member text, so members cannot forge the tag.
export function attachmentTags(body, escape) {
  return attachmentRefs(body)
    .map((ref) => ` <attachment ${FIELDS.map((field) => `${field}="${escape(ref[field]).replace(/"/g, '&quot;').replace(/\r|\n/g, ' ')}"`).join(' ')}/>`)
    .join('');
}
