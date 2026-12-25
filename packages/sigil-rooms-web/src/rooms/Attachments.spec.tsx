import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, createClient } from '../api/client';
import { AuthContext } from '../auth/AuthContext';
import { Attachments } from './Attachments';
import type { HistoryItem } from '../api/types';
import { renderWithClient } from '../testUtils';
import { RoomList } from './RoomList';
import { RowView } from './RowView';
import { ThreadPanel } from './ThreadPanel';
import { attachmentSummary, type AttachmentRef } from './attachmentRefs';

const content = new TextEncoder().encode('file bytes');
const ref = (mediaType: string, id = 'att_1'): AttachmentRef => ({
  attachment_id: id, media_type: mediaType, bytes: content.byteLength, sha256: createHash('sha256').update(content).digest('hex'),
});

function show(getAttachment: (roomId: string, id: string) => Promise<ArrayBuffer>, attachments: AttachmentRef[]) {
  const value = { client: { getAttachment } } as never;
  return render(<AuthContext.Provider value={value}><Attachments roomId="room_1" attachments={attachments} /></AuthContext.Provider>);
}

const create = vi.fn(() => 'blob:checked');
const revoke = vi.fn();
let click: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  create.mockClear();
  revoke.mockClear();
  URL.createObjectURL = create;
  URL.revokeObjectURL = revoke;
  click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});
afterEach(() => click.mockRestore());

describe('Attachments', () => {
  it('shows an image from a blob after the digest check and revokes it on unmount', async () => {
    const fetched = vi.fn(async () => content.slice().buffer);
    const view = show(fetched, [ref('image/png')]);
    expect(await screen.findByRole('img')).toHaveAttribute('src', 'blob:checked');
    expect(fetched).toHaveBeenCalledWith('room_1', 'att_1');
    expect(screen.getByRole('link', { name: 'Save' })).toHaveAttribute('download', 'att_1.png');
    expect(click).not.toHaveBeenCalled();
    view.unmount();
    expect(revoke).toHaveBeenCalledWith('blob:checked');
  });

  it('offers no open or save action when the bytes differ', async () => {
    show(async () => new TextEncoder().encode('FILE BYTES').buffer, [ref('image/png')]);
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed verification');
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it('fetches a PDF only on request, then saves it', async () => {
    const fetched = vi.fn(async () => content.slice().buffer);
    show(fetched, [ref('application/pdf')]);
    expect(fetched).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(await screen.findByRole('link', { name: 'Save' })).toHaveAttribute('download', 'att_1.pdf');
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('says a 404 is not available and retries other failures', async () => {
    show(async () => { throw new ApiError('HTTP_404', 404, 'Not found'); }, [ref('image/png')]);
    expect(await screen.findByText('Not available.')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();

    const flaky = vi.fn().mockRejectedValueOnce(new ApiError('NETWORK', 0, 'down')).mockResolvedValue(content.slice().buffer);
    show(flaky, [ref('image/gif', 'att_2')]);
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('img')).toBeInTheDocument();
  });

  it('summarises attachment-only messages', () => {
    expect(attachmentSummary(undefined)).toBe('');
    expect(attachmentSummary([ref('image/png')])).toBe('Image');
    expect(attachmentSummary([ref('application/pdf')])).toBe('PDF');
    expect(attachmentSummary([ref('image/png'), ref('image/png', 'att_2')])).toBe('2 attachments');
  });
});

describe('getAttachment', () => {
  const ok = () => vi.fn(async () => new Response(content.slice(), { status: 200 }));

  it('sends the bearer in token mode and the cookie in cookie mode', async () => {
    const token = ok();
    await createClient({ baseUrl: 'http://relay', getToken: () => 't', fetchImpl: token }).getAttachment!('room 1', 'att_1');
    expect(token).toHaveBeenCalledWith('http://relay/v1/rooms/room%201/attachments/att_1', { method: 'GET', headers: { authorization: 'Bearer t' } });
    const cookie = ok();
    const body = await createClient({ mode: 'cookie', baseUrl: '', fetchImpl: cookie }).getAttachment!('r', 'att_1');
    expect(cookie).toHaveBeenCalledWith('/v1/rooms/r/attachments/att_1', { method: 'GET', credentials: 'same-origin' });
    expect(Array.from(new Uint8Array(body))).toEqual(Array.from(content));
  });

  it('rejects with the status', async () => {
    const onUnauthorized = vi.fn();
    const client = createClient({ baseUrl: 'http://relay', getToken: () => 't', onUnauthorized, fetchImpl: async () => new Response('', { status: 401 }) });
    await expect(client.getAttachment!('r', 'att_1')).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalled();
  });
});

const file = ref('application/pdf');
function fileOnly(seq: number, id: string, root?: string): HistoryItem {
  return {
    room_seq: String(seq), message_id: id, canonical_bytes: 'b',
    envelope: { message_id: id, message_type: 'room.message', sender: { endpoint_id: 'ep_a', owner_id: 'u' }, body: { text: '', attachments: [file], ...(root ? { thread_root_id: root } : {}) }, created_at: 't' },
  };
}

describe('attachment-only messages', () => {
  it('shows the file in a row with no empty text, and names it in the reply preview', () => {
    const item = fileOnly(1, 'm1');
    const value = { client: {} } as never;
    const view = render(
      <AuthContext.Provider value={value}><ul>
        <RowView row={{ key: 'm1', seq: 1n, item }} roomId="room_1" sender={null} onReply={() => {}} latestReplies={[fileOnly(2, 'm2', 'm1')]} />
      </ul></AuthContext.Provider>,
    );
    expect(screen.getByRole('button', { name: 'Download' })).toBeInTheDocument();
    expect(view.container.querySelector('li > .text')).toBeNull();
    expect(view.container.querySelector('.reply-preview-text')).toHaveTextContent('PDF');
    expect(screen.queryByRole('button', { name: 'Copy text' })).toBeNull();
  });

  it('shows the file on a thread root', async () => {
    renderWithClient(<ThreadPanel roomId="room_1" rootId="m1" pending={[]} onSend={() => {}} onClose={() => {}} disabledReason={null} />, {
      history: async () => ({ code: 'OK', items: [fileOnly(1, 'm1')], next_after_seq: '1' }),
    });
    expect(await screen.findByRole('list', { name: 'Attachments' })).toBeInTheDocument();
  });

  it('previews the file kind in the room list', async () => {
    renderWithClient(<RoomList selectedId={null} onSelect={() => {}} />, {
      listRooms: async () => [{ conversation_id: 'room_1', workspace_id: 'ws', name: 'build', description: null, created_at: 't', max_agent_turns: 6 }],
      history: async () => ({ code: 'OK', items: [fileOnly(1, 'm1')], next_after_seq: '1' }),
    });
    expect(await screen.findByText(/: PDF$/)).toBeInTheDocument();
  });
});
