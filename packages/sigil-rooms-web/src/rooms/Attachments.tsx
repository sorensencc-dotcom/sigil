import { useContext, useEffect, useRef, useState } from 'react';
import { AuthContext } from '../auth/AuthContext';
import { attachmentFileName, attachmentKind, formatBytes, isImage, matchesDigest, type AttachmentRef } from './attachmentRefs';

// idle: not fetched. tampered: bytes differ from the signed reference, so no
// open or save action is offered. gone: the relay no longer serves it to us.
type Load = { state: 'idle' | 'loading' | 'tampered' | 'gone' | 'error' } | { state: 'ready'; url: string };

const MESSAGES = {
  tampered: 'Failed verification. The file does not match the signed message.',
  gone: 'Not available.',
  error: "Couldn't load.",
} as const;

function AttachmentItem({ roomId, attachment }: { roomId?: string; attachment: AttachmentRef }) {
  const client = useContext(AuthContext)?.client;
  const image = isImage(attachment.media_type);
  const [load, setLoad] = useState<Load>({ state: 'idle' });
  // Images load when they come near the screen; other files load on request.
  const [wanted, setWanted] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const box = useRef<HTMLLIElement>(null);
  const save = useRef<HTMLAnchorElement>(null);
  const { attachment_id: id, media_type: mediaType, bytes, sha256 } = attachment;

  useEffect(() => {
    if (!image || wanted) return undefined;
    if (typeof IntersectionObserver === 'undefined' || !box.current) {
      setWanted(true);
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setWanted(true);
    }, { rootMargin: '300px' });
    observer.observe(box.current);
    return () => observer.disconnect();
  }, [image, wanted]);

  useEffect(() => {
    if (!wanted) return undefined;
    let url: string | null = null;
    let cancelled = false;
    setLoad({ state: 'loading' });
    void (async () => {
      try {
        if (!client?.getAttachment || !roomId) throw new Error('attachments unavailable');
        const content = await client.getAttachment(roomId, id);
        const matches = await matchesDigest(content, { attachment_id: id, media_type: mediaType, bytes, sha256 });
        if (cancelled) return;
        if (!matches) return setLoad({ state: 'tampered' });
        // The type comes from the signed reference, never from the response header.
        url = URL.createObjectURL(new Blob([content], { type: mediaType }));
        setLoad({ state: 'ready', url });
      } catch (error) {
        if (!cancelled) setLoad({ state: (error as { status?: number }).status === 404 ? 'gone' : 'error' });
      }
    })();
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [wanted, attempt, client, roomId, id, mediaType, bytes, sha256]);

  // A file the reader asked for is saved as soon as it passes the check.
  useEffect(() => {
    if (!image && load.state === 'ready') save.current?.click();
  }, [image, load]);

  const label = `${attachmentKind(attachment)}, ${formatBytes(bytes)}`;
  const name = attachmentFileName(attachment);
  const failed = load.state === 'tampered' || load.state === 'gone' || load.state === 'error';
  return (
    <li ref={box} className="attachment" data-image={image || undefined} data-state={load.state}>
      {image && !failed ? (
        <span className="attachment-frame">
          {load.state === 'ready' ? <img src={load.url} alt={`Attached image, ${formatBytes(bytes)}`} /> : <span>Loading image…</span>}
        </span>
      ) : null}
      <span className="attachment-row">
        <span className="attachment-label">{label}</span>
        {failed ? <span className="attachment-problem" role={load.state === 'tampered' ? 'alert' : 'status'}>{MESSAGES[load.state as keyof typeof MESSAGES]}</span> : null}
        {load.state === 'ready' ? <a ref={save} href={load.url} download={name}>Save</a> : null}
        {!image && (load.state === 'idle' || load.state === 'loading') ? (
          <button type="button" className="ghost" disabled={load.state === 'loading'} onClick={() => setWanted(true)}>
            {load.state === 'loading' ? 'Checking…' : 'Download'}
          </button>
        ) : null}
        {load.state === 'error' ? <button type="button" className="ghost" onClick={() => setAttempt((count) => count + 1)}>Retry</button> : null}
      </span>
    </li>
  );
}

export function Attachments({ roomId, attachments }: { roomId?: string; attachments?: AttachmentRef[] }) {
  if (!attachments?.length) return null;
  return (
    <ul className="attachments" aria-label="Attachments">
      {attachments.map((attachment) => <AttachmentItem key={attachment.attachment_id} roomId={roomId} attachment={attachment} />)}
    </ul>
  );
}
