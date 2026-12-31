import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/client';
import type { Member } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import {
  ALLOWED_ATTACHMENT_TYPES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  formatBytes,
  validateAttachmentFile,
  type AttachmentRef,
} from './attachmentRefs';
import { previewRecipients, type AgentPreview, type RecipientPreview, type WontWakeReason } from './recipientPreview';
import { normalizeMentions, roomMemberName } from './resolveMentions';
import type { LoginFor, NameFor } from './useContacts';

interface PendingAttachment {
  localId: string;
  roomId: string;
  name: string;
  size: number;
  status: 'uploading' | 'ready' | 'error';
  ref?: AttachmentRef;
  error?: string;
}

function uploadErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 413) return error.message || 'Room attachment limit (100 MB) or 5 MB file limit exceeded.';
    if (error.status === 415) return error.message || 'Unsupported file type.';
    return error.message;
  }
  return error instanceof Error ? error.message : 'Upload failed.';
}

interface MentionRange {
  start: number;
  cursor: number;
  query: string;
}

function activeMention(value: string, cursor: number): MentionRange | null {
  const start = value.lastIndexOf('@', cursor - 1);
  if (start < 0 || value.slice(start + 1, cursor).includes('\n')) return null;
  return { start, cursor, query: value.slice(start + 1, cursor) };
}

const WONT_WAKE: Record<WontWakeReason, string> = {
  not_mentioned: 'not mentioned',
  report_only: 'posts reports only',
  not_allowed: 'only its owner can wake it',
  no_router: 'no router picks for you',
};

function Recipients({ preview, name }: { preview: RecipientPreview; name: (endpointId: string) => string }) {
  const list = (status: AgentPreview['status']) => preview.agents.filter((agent) => agent.status === status).map((agent) => name(agent.endpointId));
  const wakes = list('wakes');
  const unknown = list('unknown');
  const candidates = list('router_candidate');
  const wontWake = preview.agents.flatMap((agent) => (agent.status === 'wont_wake' ? [`${name(agent.endpointId)} (${WONT_WAKE[agent.reason]})`] : []));
  return (
    <div className="recipients" aria-label="Who this message wakes">
      {preview.mode === 'router' ? (
        // A prediction: the router reads the message and picks, or picks no one.
        <>
          {candidates.length > 0 ? <p>The router decides. It may wake {candidates.join(', ')}.</p> : null}
          {unknown.length > 0 ? <p>The router may also consider these agents if you own them: {unknown.join(', ')}.</p> : null}
        </>
      ) : (
        <>
          {wakes.length > 0 ? <p>Will wake: {wakes.join(', ')}</p> : null}
          {unknown.length > 0 ? <p>Wakes only if you own it: {unknown.join(', ')}</p> : null}
          {wakes.length === 0 && unknown.length === 0 ? <p>Wakes no agent.</p> : null}
        </>
      )}
      {wontWake.length > 0 ? <p>Won't wake: {wontWake.join(', ')}</p> : null}
    </div>
  );
}

function coarsePointer(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
}

export function Composer({
  send,
  disabledReason,
  roomId,
  label = 'Message',
  members = [],
  nameFor,
  loginFor,
  viewer = null,
  postingAs = null,
}: {
  send: (text: string, attachments?: AttachmentRef[]) => void;
  disabledReason: string | null;
  roomId?: string;
  label?: string;
  members?: Member[];
  nameFor?: NameFor;
  loginFor?: LoginFor;
  /** This browser's endpoint ID, so owner-only agents can be judged. */
  viewer?: string | null;
  /** Display name for this browser. The signing key is not named here. */
  postingAs?: string | null;
}) {
  const { client } = useAuth();
  const [text, setText] = useState('');
  const [mention, setMention] = useState<MentionRange | null>(null);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  // Uploads removed before the relay answered; their files are discarded when it does.
  const removedUploads = useRef(new Set<string>());
  // Latest list and client for the unmount cleanup below.
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const clientRef = useRef(client);
  clientRef.current = client;
  // Leaving the room or closing the thread drops unsent files. Discard them so they
  // stop counting against the sender's unsent-upload limit right away, not after an hour.
  useEffect(() => () => {
    for (const item of attachmentsRef.current) {
      if (item.status === 'uploading') removedUploads.current.add(item.localId);
      else if (item.status === 'ready' && item.ref) void clientRef.current?.discardAttachment?.(item.roomId, item.ref.attachment_id).catch(() => {});
    }
  }, []);
  const disabled = disabledReason !== null;
  const canAttach = Boolean(roomId && client?.uploadAttachment);
  const uploading = attachments.some((item) => item.status === 'uploading');
  const readyRefs = attachments.flatMap((item) => (item.status === 'ready' && item.ref ? [item.ref] : []));
  // The same resolution useSend applies, so the preview and the sent mentions agree.
  const preview = disabled || !text.trim() ? null : previewRecipients(normalizeMentions(text, members, nameFor, loginFor).mentions, members, viewer);
  const suggestions = mention && !disabled
    ? members.filter((member) => roomMemberName(member, members, nameFor, loginFor).toLowerCase().includes(mention.query.toLowerCase()))
    : [];
  function insertAt() {
    const cursor = textarea.current?.selectionStart ?? text.length;
    const next = `${text.slice(0, cursor)}@${text.slice(cursor)}`;
    const nextCursor = cursor + 1;
    setText(next);
    setMention({ start: cursor, cursor: nextCursor, query: '' });
    requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(nextCursor, nextCursor);
    });
  }
  function chooseMention(member: Member) {
    if (!mention) return;
    const name = roomMemberName(member, members, nameFor, loginFor);
    const insertion = `@${name} `;
    const next = `${text.slice(0, mention.start)}${insertion}${text.slice(mention.cursor)}`;
    const cursor = mention.start + insertion.length;
    setText(next);
    setMention(null);
    requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(cursor, cursor);
    });
  }
  // Best effort: the relay expires an unsent upload anyway.
  function discard(uploadRoomId: string, ref: AttachmentRef) {
    void clientRef.current?.discardAttachment?.(uploadRoomId, ref.attachment_id).catch(() => {});
  }
  function removeAttachment(item: PendingAttachment) {
    if (item.status === 'uploading') removedUploads.current.add(item.localId);
    if (item.ref) discard(item.roomId, item.ref);
    setAttachments((prev) => prev.filter((candidate) => candidate.localId !== item.localId));
    setAttachmentNotice(null);
  }
  function addFiles(fileList: FileList | File[]) {
    if (disabled || !roomId || !client?.uploadAttachment) return;
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;
    const available = MAX_ATTACHMENTS_PER_MESSAGE - attachments.length;
    if (available <= 0) {
      setAttachmentNotice(`At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message.`);
      return;
    }
    const accepted = incoming.slice(0, available);
    setAttachmentNotice(
      incoming.length > available ? `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message.` : null,
    );
    const upload = client.uploadAttachment;
    for (const file of accepted) {
      const localId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
      const validationError = validateAttachmentFile(file);
      if (validationError) {
        setAttachments((prev) => [...prev, { localId, roomId, name: file.name, size: file.size, status: 'error', error: validationError }]);
        continue;
      }
      setAttachments((prev) => [...prev, { localId, roomId, name: file.name, size: file.size, status: 'uploading' }]);
      void upload(roomId, file, file.type).then(
        (ref) => {
          if (removedUploads.current.delete(localId)) return discard(roomId, ref);
          setAttachments((prev) => prev.map((item) => (item.localId === localId ? { ...item, status: 'ready', ref } : item)));
        },
        (error) => {
          setAttachments((prev) =>
            prev.map((item) => (item.localId === localId ? { ...item, status: 'error', error: uploadErrorMessage(error) } : item)),
          );
        },
      );
    }
  }
  return (
    <form
      className={`composer${dragging ? ' composer-drop-active' : ''}`}
      // Only file drags are ours: text still drops into the box. A file is always claimed,
      // even while disabled, or the browser would leave the page to open it.
      onDragOver={(event) => {
        if (!event.dataTransfer?.types?.includes('Files')) return;
        event.preventDefault();
        if (canAttach && !disabled) setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        if (!event.dataTransfer?.types?.includes('Files')) return;
        event.preventDefault();
        setDragging(false);
        if (event.dataTransfer?.files?.length) addFiles(event.dataTransfer.files);
      }}
      onSubmit={(event) => {
        event.preventDefault();
        const trimmed = text.trim();
        if (disabled || uploading) return;
        if (!trimmed && readyRefs.length === 0) return;
        if (readyRefs.length > 0) send(trimmed, readyRefs);
        else send(trimmed);
        setText('');
        setMention(null);
        // Failed files stay, so none disappears as if it had been sent.
        setAttachments((prev) => prev.filter((item) => item.status === 'error'));
        setAttachmentNotice(null);
      }}
    >
      {disabledReason ? <p className="reason">{disabledReason}</p> : null}
      {postingAs ? <p className="posting-as">Posting as {postingAs}</p> : null}
      {attachmentNotice ? <p className="composer-attachment-notice" role="alert">{attachmentNotice}</p> : null}
      {attachments.length > 0 ? (
        <ul className="composer-attachments" aria-label="Pending attachments">
          {attachments.map((item) => (
            <li key={item.localId} className="composer-attachment" data-state={item.status}>
              <span className="composer-attachment-name">{item.name}</span>
              <span className="composer-attachment-size">{formatBytes(item.size)}</span>
              {item.status === 'uploading' ? <span className="composer-attachment-status">Uploading…</span> : null}
              {item.status === 'error' ? <span className="composer-attachment-error" role="alert">{item.error}</span> : null}
              <button
                type="button"
                className="ghost"
                aria-label={`Remove ${item.name}`}
                onClick={() => removeAttachment(item)}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="composer-pill">
      <textarea
        ref={textarea}
        aria-label={label}
        aria-autocomplete="list"
        aria-controls={suggestions.length > 0 ? 'mention-options' : undefined}
        value={text}
        disabled={disabled}
        onChange={(event) => {
          setText(event.target.value);
          setMention(activeMention(event.target.value, event.target.selectionStart));
        }}
        placeholder={coarsePointer() ? undefined : 'Enter to send, Shift+Enter for a new line'}
        aria-keyshortcuts={coarsePointer() ? undefined : 'Enter'}
        onKeyDown={(event) => {
          // Enter sends, Shift+Enter adds a line. Leave the key alone while an input method is
          // composing a character, with another modifier held, and on touch screens, whose
          // keyboards have no Shift+Enter, so there Enter keeps adding a line and Send sends.
          if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
          if (event.nativeEvent.isComposing || coarsePointer()) return;
          event.preventDefault();
          const first = suggestions[0];
          if (first) {
            chooseMention(first);
            return;
          }
          event.currentTarget.form?.requestSubmit();
        }}
      />
      {suggestions.length > 0 ? (
        <ul className="mention-picker" id="mention-options" role="listbox" aria-label="Room members">
          {suggestions.map((member) => {
            const name = roomMemberName(member, members, nameFor, loginFor);
            return (
              <li key={member.endpoint_id}>
                <button type="button" role="option" aria-label={`Mention ${name}`} onMouseDown={(event) => event.preventDefault()} onClick={() => chooseMention(member)}>
                  {name}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {canAttach ? (
        <>
          <input
            ref={fileInput}
            type="file"
            hidden
            multiple
            accept={ALLOWED_ATTACHMENT_TYPES.join(',')}
            aria-label="Choose attachment"
            onChange={(event) => {
              if (event.target.files?.length) addFiles(event.target.files);
              event.target.value = '';
            }}
          />
          <button
            type="button"
            className="ghost composer-attach"
            aria-label="Attach file"
            disabled={disabled || attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE}
            onClick={() => fileInput.current?.click()}
          >
            Attach
          </button>
        </>
      ) : null}
      <button type="button" className="ghost composer-at" aria-label="Mention someone" disabled={disabled} onClick={insertAt}>@</button>
      <button type="submit" disabled={disabled || uploading}>Send</button>
      </div>
      {preview ? (
        <Recipients
          preview={preview}
          // An empty display name makes roomMemberName read the member row's.
          name={(endpointId) => roomMemberName({ endpoint_id: endpointId, display_name: '' }, members, nameFor, loginFor)}
        />
      ) : null}
    </form>
  );
}
