// Room attachments (#276). The signed envelope carries only these four fields;
// the bytes come from the relay and are checked against them before use.
export interface AttachmentRef {
  attachment_id: string;
  media_type: string;
  bytes: number;
  sha256: string;
}

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 3;

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'application/pdf': 'pdf',
};

export const ALLOWED_ATTACHMENT_TYPES = Object.keys(EXTENSIONS);

export function validateAttachmentFile(file: { size: number; type: string }): string | null {
  if (file.size <= 0) return 'File is empty.';
  if (file.size > MAX_ATTACHMENT_BYTES) return `File exceeds the ${formatBytes(MAX_ATTACHMENT_BYTES)} limit.`;
  if (file.type && !(file.type in EXTENSIONS)) return 'Unsupported file type. Allowed: PNG, JPEG, WebP, GIF, PDF.';
  return null;
}

export const isImage = (mediaType: string) => mediaType.startsWith('image/') && mediaType in EXTENSIONS;

// The envelope has no filename, so the id and type make one.
export const attachmentFileName = (ref: AttachmentRef) => `${ref.attachment_id}.${EXTENSIONS[ref.media_type] ?? 'bin'}`;

export const attachmentKind = (ref: AttachmentRef) => (isImage(ref.media_type) ? 'Image' : ref.media_type === 'application/pdf' ? 'PDF' : 'File');

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Stands in for the text of an attachment-only message in previews.
export function attachmentSummary(refs: AttachmentRef[] | undefined): string {
  if (!refs?.length) return '';
  return refs.length === 1 ? attachmentKind(refs[0]!) : `${refs.length} attachments`;
}

export async function matchesDigest(content: ArrayBuffer, ref: AttachmentRef): Promise<boolean> {
  if (content.byteLength !== ref.bytes) return false;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(content)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('') === ref.sha256;
}
